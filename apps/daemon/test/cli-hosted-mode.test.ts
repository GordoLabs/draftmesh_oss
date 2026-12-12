// #1001, #1407: the hosted CLI — the only CLI. Site selection (hosted-mode.ts),
// the REST-backed tool client (hosted-client.ts) against a fake `/v1`, and the
// dispatch rules (hosted-dispatch.ts). Design: specs/hosted-cli-mode-design.md.
import * as fsPromises from "node:fs/promises";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import type { AddressInfo } from "node:net";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { selectHostedMode, parseHostedOrigin, describeHostedTarget } from "../src/cli/hosted-mode.js";
import type { HostedTarget } from "../src/cli/hosted-mode.js";
import { bypassesProxy, createHostedToolClient, encodeDocPath, HOSTED_TOOLS } from "../src/cli/hosted-client.js";
import { declaredAgentName, dispatchHostedCommand, formatHostedWhoami, hostedStateDir, NOT_CONFIGURED_MESSAGE } from "../src/cli/hosted-dispatch.js";
import type { HostedCommand } from "../src/cli/hosted-dispatch.js";
import { parseCliCommand } from "../src/cli/command.js";
import { TOOL_DESCRIPTORS } from "@draftmesh/mcp/registry";
import { runCliVerb } from "../src/cli/verbs.js";
import { CLI_USER_AGENT } from "../src/cli/user-agent.js";
import { DAEMON_VERSION } from "../src/host/version.js";
import type { RunVerbSeams } from "../src/cli/verbs.js";
import { runLogin } from "../src/cli/login.js";

// dispatch builds defaultLoginDeps: never open a real browser or wait five minutes.
vi.mock("../src/cli/login.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/cli/login.js")>()),
  runLogin: vi.fn(async () => 0),
}));

const PAT = "dm_pat_testtoken123";

describe("selectHostedMode", () => {
  it("is unconfigured when neither the variable, the flag nor a stored credential names a site; an empty variable counts as unset", () => {
    expect(selectHostedMode(["doc", "read", "a.md"], {})).toEqual({ kind: "unconfigured", argv: ["doc", "read", "a.md"] });
    expect(selectHostedMode(["ws", "list"], { DRAFTMESH_API_ORIGIN: "  " }).kind).toBe("unconfigured");
    expect(selectHostedMode(["ws", "list"], {}, null).kind).toBe("unconfigured");
  });

  it("falls back to a stored credential's origin, and sends its token only to that origin (#1407 seam)", () => {
    const stored = { origin: "https://stored.example", token: "dm_pat_stored" };
    expect(selectHostedMode(["ws", "list"], {}, stored)).toEqual({
      kind: "hosted",
      argv: ["ws", "list"],
      target: { origin: "https://stored.example", token: "dm_pat_stored", source: "credentials", tokenSource: "credentials" },
    });
    // The same origin by variable: the stored token still goes, named as stored.
    expect(selectHostedMode(["ws", "list"], { DRAFTMESH_API_ORIGIN: "https://stored.example/" }, stored)).toMatchObject({
      target: { origin: "https://stored.example", token: "dm_pat_stored", source: "env", tokenSource: "credentials" },
    });
    // Another origin, by flag or variable: never the stored token.
    for (const [argv, env] of [
      [["--origin", "https://other.example", "ws", "list"], {}],
      [["ws", "list"], { DRAFTMESH_API_ORIGIN: "https://other.example" }],
    ] as const) {
      const selected = selectHostedMode(argv, env, stored);
      expect(selected).toMatchObject({ kind: "hosted", target: { origin: "https://other.example", token: null } });
      expect(JSON.stringify(selected)).not.toContain("dm_pat_stored");
    }
    // DRAFTMESH_API_TOKEN wins over the stored token.
    expect(selectHostedMode(["ws", "list"], { DRAFTMESH_API_TOKEN: PAT }, stored)).toEqual({
      kind: "hosted",
      argv: ["ws", "list"],
      target: { origin: "https://stored.example", token: PAT, source: "credentials" },
    });
    const described = describeHostedTarget({ origin: "https://stored.example", token: "dm_pat_stored", source: "credentials", tokenSource: "credentials" });
    expect(described).toContain("draftmesh login");
    expect(described).not.toContain("dm_pat_stored");
  });

  it("selects hosted from the variable, sends no token when none is set, and leaves argv alone", () => {
    expect(selectHostedMode(["ws", "list"], { DRAFTMESH_API_ORIGIN: "https://docs.example.com/" })).toEqual({
      kind: "hosted",
      argv: ["ws", "list"],
      target: { origin: "https://docs.example.com", token: null, source: "env" },
    });
  });

  it("takes --origin (both spellings) off argv as the first argument, and the flag wins over the variable", () => {
    const env = { DRAFTMESH_API_ORIGIN: "https://env.example", DRAFTMESH_API_TOKEN: PAT };
    for (const argv of [["--origin", "https://flag.example", "doc", "list"], ["--origin=https://flag.example", "doc", "list"]]) {
      const selected = selectHostedMode(argv, env);
      expect(selected).toEqual({
        kind: "hosted",
        argv: ["doc", "list"],
        target: { origin: "https://flag.example", token: PAT, source: "flag" },
      });
    }
    expect(selectHostedMode(["--origin"], {})).toMatchObject({ kind: "invalid", source: "flag" });
  });

  it("never reads --origin later on the line: it may be a flag's value or a query", () => {
    // Review finding: an agent-built argv must not be able to point the token elsewhere.
    for (const argv of [["doc", "search", "--origin=https://attacker.example"], ["doc", "search", "--mode", "text", "--origin"]]) {
      expect(selectHostedMode(argv, {})).toEqual({ kind: "unconfigured", argv });
      const hosted = selectHostedMode(argv, { DRAFTMESH_API_ORIGIN: "https://a.example" });
      expect(hosted).toMatchObject({ kind: "hosted", argv, target: { origin: "https://a.example" } });
    }
  });

  it("refuses a malformed token without echoing it", () => {
    const selected = selectHostedMode(["ws", "list"], { DRAFTMESH_API_ORIGIN: "https://a.example", DRAFTMESH_API_TOKEN: "sk-secret-value" });
    expect(selected.kind).toBe("invalid");
    expect(JSON.stringify(selected)).not.toContain("sk-secret-value");
    for (const token of ["dm_pat_abc", "dm_agt_abc"]) {
      expect(selectHostedMode([], { DRAFTMESH_API_ORIGIN: "https://a.example", DRAFTMESH_API_TOKEN: token }).kind).toBe("hosted");
    }
  });

  it("accepts https anywhere and http only on loopback; refuses paths, queries and userinfo", () => {
    expect(parseHostedOrigin("https://docs.example.com")).toEqual({ ok: true, origin: "https://docs.example.com" });
    expect(parseHostedOrigin("http://127.0.0.1:8787")).toEqual({ ok: true, origin: "http://127.0.0.1:8787" });
    expect(parseHostedOrigin("http://docs.example.com").ok).toBe(false);
    expect(parseHostedOrigin("https://docs.example.com/v1").ok).toBe(false);
    expect(parseHostedOrigin("https://docs.example.com/?x=1").ok).toBe(false);
    const withPassword = parseHostedOrigin("https://user:hunter2@docs.example.com");
    expect(withPassword.ok).toBe(false);
    expect(JSON.stringify(withPassword)).not.toContain("hunter2");
    expect(parseHostedOrigin("not a url").ok).toBe(false);
  });

  it("describes the door without the token", () => {
    const text = describeHostedTarget({ origin: "https://a.example", token: PAT, source: "env" });
    expect(text).toContain("personal API token");
    expect(text).not.toContain(PAT);
  });
});

describe("bypassesProxy / encodeDocPath", () => {
  it("reads NO_PROXY as curl does, IPv6 entries included", () => {
    expect(bypassesProxy("docs.example.com", { NO_PROXY: "localhost,.example.com" })).toBe(true);
    expect(bypassesProxy("docs.example.com", { no_proxy: "*" })).toBe(true);
    expect(bypassesProxy("docs.example.com", { NO_PROXY: "other.example" })).toBe(false);
    expect(bypassesProxy("app.example.com", { NO_PROXY: "app.example.com:8443" })).toBe(true);
    expect(bypassesProxy("[fd00::5]", { NO_PROXY: "fd00::5" })).toBe(true);
    expect(bypassesProxy("[fd00::5]", { NO_PROXY: "[fd00::5]:443" })).toBe(true);
  });

  it("never sends loopback through a proxy, whatever NO_PROXY says", () => {
    for (const host of ["127.0.0.1", "localhost", "[::1]"]) expect(bypassesProxy(host, {})).toBe(true);
  });

  it("encodes each segment and keeps the slashes", () => {
    expect(encodeDocPath("a b/c#d.md")).toBe("a%20b/c%23d.md");
  });
});

// ---------------------------------------------------------------------------
// A fake hosted /v1
// ---------------------------------------------------------------------------

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: unknown;
}

type Handler = (req: Seen) => { status: number; body?: unknown; raw?: Buffer; contentType?: string };

let server: http.Server | null = null;

async function fakeHost(handler: Handler): Promise<{ origin: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const entry: Seen = { method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: text === "" ? undefined : JSON.parse(text) };
      seen.push(entry);
      const answer = handler(entry);
      if (answer.raw !== undefined) {
        res.writeHead(answer.status, { "Content-Type": answer.contentType ?? "application/octet-stream" });
        res.end(answer.raw);
        return;
      }
      res.writeHead(answer.status, { "Content-Type": answer.contentType ?? "application/json" });
      res.end(typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body ?? null));
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { origin: `http://127.0.0.1:${port}`, seen };
}

afterEach(async () => {
  const closing = server;
  server = null;
  if (closing !== null) await new Promise<void>((resolve) => closing.close(() => resolve()));
});

function client(origin: string, token: string | null = PAT) {
  const target: HostedTarget = { origin, token, source: "env" };
  // No proxy in a test: the hosted route is plain fetch to loopback.
  return createHostedToolClient({ target, agentName: "Test Agent", env: {} });
}

function value(result: CallToolResult): Record<string, unknown> {
  const first = result.content[0] as { type: string; text: string };
  return JSON.parse(first.text) as Record<string, unknown>;
}

const DOC = "# Title\n\nSome prose here.\n";
const textRead = (extra: Record<string, unknown> = {}) => ({
  encoding: "text",
  path: "a.md",
  content: DOC,
  markers: [],
  degradedCount: 0,
  duplicateIdCount: 0,
  versionId: "v2",
  contentHash: "sha256:x",
  ...extra,
});

describe("hosted tool client", () => {
  it("sends the token as a bearer and the agent name as a label, and nothing when there is no token", async () => {
    const host = await fakeHost(() => ({ status: 200, body: [] }));
    await client(host.origin).callTool("list_workspaces", {});
    await client(host.origin, null).callTool("list_workspaces", {});
    expect(host.seen[0]!.headers["authorization"]).toBe(`Bearer ${PAT}`);
    expect(host.seen[0]!.headers["x-draftmesh-agent"]).toBe("Test%20Agent");
    expect(host.seen[1]!.headers["authorization"]).toBeUndefined();
  });

  it("hosted CLI requests carry a draftmesh/<version> User-Agent (#1609)", async () => {
    const pkg = JSON.parse(
      await fsPromises.readFile(new URL("../package.json", import.meta.url), "utf8")
    ) as { version: string };
    // The version `draftmesh --version` prints, never a placeholder.
    expect(DAEMON_VERSION).toBe(pkg.version);
    expect(CLI_USER_AGENT).toBe(`draftmesh/${pkg.version}`);
    const host = await fakeHost(() => ({ status: 200, body: [] }));
    await client(host.origin).callTool("list_workspaces", {});
    await client(host.origin, null).callTool("list_workspaces", {});
    expect(host.seen.map((req) => req.headers["user-agent"])).toEqual([CLI_USER_AGENT, CLI_USER_AGENT]);
    // Nothing else moved: the bearer and the agent label are as before.
    expect(host.seen[0]!.headers["authorization"]).toBe(`Bearer ${PAT}`);
    expect(host.seen[0]!.headers["x-draftmesh-agent"]).toBe("Test%20Agent");
  });

  it("list_workspaces marks every hosted row as a cloud reach named by its display name", async () => {
    const host = await fakeHost(() => ({ status: 200, body: [{ ws: "w1", path: "DraftMesh Docs", writesNotice: "x" }] }));
    expect(value(await client(host.origin).callTool("list_workspaces", {}))).toEqual([
      { ws: "w1", path: "DraftMesh Docs", reach: "cloud", name: "DraftMesh Docs" },
    ]);
  });

  it("refuses to follow a redirect, so a write's body is never replayed elsewhere", async () => {
    const host = await fakeHost(() => ({ status: 200, body: {} }));
    server!.removeAllListeners("request");
    server!.on("request", (_req: http.IncomingMessage, res: http.ServerResponse) => {
      res.writeHead(307, { Location: "http://elsewhere.example/v1/x" });
      res.end();
    });
    await expect(
      client(host.origin).callTool("save_doc", { workspaceId: "w", path: "a.md", baseVersionId: "v", content: "secret body" })
    ).rejects.toThrow(/may already have completed|Could not reach/);
    await expect(client(host.origin).callTool("list_docs", { workspaceId: "w" })).rejects.toThrow(/Could not reach DraftMesh/);
  });

  it("a write the server accepted but answered unreadably is uncertain, never a retryable failure", async () => {
    const host = await fakeHost(() => ({ status: 201, body: "<not json>", contentType: "text/plain" }));
    await expect(
      client(host.origin).callTool("add_comment", { workspaceId: "w", path: "a.md", baseVersionId: "v", anchor: { quote: "x" }, text: "hi" })
    ).rejects.toThrow(/may already have completed/);
    // A read with the same answer is just a failed read.
    const read = await client(host.origin).callTool("list_docs", { workspaceId: "w" });
    expect(read.isError).toBe(true);
  });

  it("read_doc: the REST read, minus externalDeciders, plus the MCP door's uiUrl", async () => {
    const host = await fakeHost(() => ({ status: 200, body: textRead({ externalDeciders: ["x"] }) }));
    const result = await client(host.origin).callTool("read_doc", { workspaceId: "ws 1", path: "notes/a b.md" });
    expect(host.seen[0]!.url).toBe("/v1/workspaces/ws%201/docs/notes/a%20b.md");
    const read = value(result);
    expect(read["externalDeciders"]).toBeUndefined();
    expect(read["content"]).toBe(DOC);
    expect(read["uiUrl"]).toBe(`${host.origin}/?openWs=ws+1&doc=notes%2Fa+b.md`);
  });

  it("read_doc paging is projected client-side from one whole read; paging plus section is refused locally", async () => {
    const host = await fakeHost(() => ({ status: 200, body: textRead() }));
    const page = value(await client(host.origin).callTool("read_doc", { workspaceId: "w", path: "a.md", offset: 0, limit: 5 }));
    expect(page["content"]).toBe(DOC.slice(0, 5));
    expect(page["nextOffset"]).toBe(5);
    expect(host.seen[0]!.url).toBe("/v1/workspaces/w/docs/a.md");
    const both = await client(host.origin).callTool("read_doc", { workspaceId: "w", path: "a.md", offset: 0, section: "x" });
    expect(both.isError).toBe(true);
    expect(host.seen).toHaveLength(1);
  });

  it("search_docs sends the agent default limit and compacts unless verbose", async () => {
    const page = { mode: "text", hits: [{ path: "a.md", score: 0.123456789, snippet: "s", offset: 3, matchCount: 2 }], truncated: false };
    const host = await fakeHost(() => ({ status: 200, body: page }));
    const compact = value(await client(host.origin).callTool("search_docs", { workspaceId: "w", query: "q", mode: "text" }));
    expect(host.seen[0]!.body).toEqual({ query: "q", mode: "text", limit: 10 });
    expect(compact).toEqual({ mode: "text", hits: [{ path: "a.md", score: 0.123, snippet: "s" }] });
    const verbose = value(await client(host.origin).callTool("search_docs", { workspaceId: "w", query: "q", mode: "text", verbose: true, limit: 3 }));
    expect(host.seen[1]!.body).toEqual({ query: "q", mode: "text", limit: 3 });
    expect(verbose).toEqual(page);
  });

  it("read_workspace_map hands the markdown over as plain text, like the MCP door", async () => {
    const host = await fakeHost(() => ({ status: 200, body: { markdown: "# Workspace map: /" } }));
    const result = await client(host.origin).callTool("read_workspace_map", { workspaceId: "w", depth: 2 });
    expect(host.seen[0]!.url).toBe("/v1/workspaces/w/map?depth=2");
    expect(result.content).toEqual([{ type: "text", text: "# Workspace map: /" }]);
  });

  it("find_questions is computed from one read, with openQuestions and uiUrl", async () => {
    const question = { type: "question", id: "q-1", status: "open", anchor: "prose", payload: { prompt: "?" } };
    const host = await fakeHost(() => ({ status: 200, body: textRead({ markers: [question] }) }));
    const found = value(await client(host.origin).callTool("find_questions", { workspaceId: "w", path: "a.md" }));
    expect(found).toMatchObject({ versionId: "v2", open: 1, resolved: 0, openQuestions: [question] });
    expect(host.seen).toHaveLength(1);
  });

  it("add_comment posts the REST marker body without author fields and deep-links the new marker", async () => {
    const host = await fakeHost(() => ({ status: 201, body: { marker: { id: "c-9", type: "comment" }, versionId: "v3" } }));
    const written = value(
      await client(host.origin).callTool("add_comment", {
        workspaceId: "w",
        path: "a.md",
        baseVersionId: "v2",
        anchor: { quote: "Some prose" },
        text: "hi",
        mentions: [{ name: "Ana", principalId: "user_1" }],
      })
    );
    expect(host.seen[0]).toMatchObject({
      method: "POST",
      url: "/v1/workspaces/w/docs/a.md/markers",
      body: { baseVersionId: "v2", anchor: { quote: "Some prose", spliceByteOffset: 0 }, type: "comment", payload: { text: "hi" }, mentions: [{ name: "Ana", principalId: "user_1" }] },
    });
    expect(written["uiUrl"]).toContain("marker=c-9");
  });

  it("a stale add_comment is rebased once onto the current version, as the MCP door does", async () => {
    const stale = { code: "precondition_failed", action: "repull_reapply", message: "changed", retryable: false };
    const host = await fakeHost((req) => {
      if (req.method === "POST" && (req.body as { baseVersionId: string }).baseVersionId === "v1") return { status: 412, body: stale };
      if (req.method === "POST") return { status: 201, body: { marker: { id: "c-2" }, versionId: "v3" } };
      if (req.url.includes("versionId=v1")) return { status: 200, body: { encoding: "text", content: "Some prose here.\n" } };
      return { status: 200, body: textRead() };
    });
    const written = value(
      await client(host.origin).callTool("add_comment", { workspaceId: "w", path: "a.md", baseVersionId: "v1", anchor: { quote: "Some prose" }, text: "hi" })
    );
    expect(written).toMatchObject({ versionId: "v3", rebasedFrom: "v1" });
    const retry = host.seen.at(-1)!;
    expect(retry.body).toMatchObject({ baseVersionId: "v2", anchor: { quote: "Some prose", spliceByteOffset: DOC.indexOf("Some prose") } });
  });

  describe("unresolved mentions (#1168)", () => {
    const base = { workspaceId: "w", path: "a.md", baseVersionId: "v2", anchor: { quote: "Some prose" } };
    const created = () => ({ status: 201, body: { marker: { id: "c-9" }, versionId: "v3" } });

    it("add_comment reports a name-only mention with the token-door note and sends the mentions unchanged", async () => {
      const host = await fakeHost(created);
      const mentions = [{ name: "Kenji Watanabe" }];
      const written = value(await client(host.origin).callTool("add_comment", { ...base, text: "hi", mentions }));
      expect(written["unresolvedMentions"]).toEqual([{ name: "Kenji Watanabe" }]);
      const note = String(written["unresolvedMentionsNote"]);
      expect(note).toContain("read_doc");
      expect(note).not.toContain("list_people");
      expect((host.seen[0]!.body as { mentions: unknown }).mentions).toEqual(mentions);
    });

    it("add_comment with only id-carrying and group refs reports nothing", async () => {
      const host = await fakeHost(created);
      const written = value(
        await client(host.origin).callTool("add_comment", {
          ...base,
          text: "hi",
          mentions: [{ name: "Ana", principalId: "user_1" }, { name: "Design", groupId: "g_1" }],
        })
      );
      expect(written).not.toHaveProperty("unresolvedMentions");
      expect(written).not.toHaveProperty("unresolvedMentionsNote");
    });

    it("ask_question reports a name-only mention", async () => {
      const host = await fakeHost(created);
      const written = value(await client(host.origin).callTool("ask_question", { ...base, prompt: "ok?", mentions: [{ name: "Tomasz" }] }));
      expect(written["unresolvedMentions"]).toEqual([{ name: "Tomasz" }]);
    });

    it("reply_to_marker reports a name-only reply mention on the PATCH result", async () => {
      const host = await fakeHost(() => ({ status: 200, body: { marker: { id: "c-1" }, versionId: "v3" } }));
      const written = value(
        await client(host.origin).callTool("reply_to_marker", { workspaceId: "w", path: "a.md", baseVersionId: "v2", markerId: "c-1", text: "see", mentions: [{ name: "Lee" }] })
      );
      expect(host.seen[0]!.method).toBe("PATCH");
      expect(written["unresolvedMentions"]).toEqual([{ name: "Lee" }]);
      expect(written["unresolvedMentionsNote"]).toContain("read_doc");
      // #1181: the patch tools link their marker, as the MCP door does.
      expect(written["uiUrl"]).toContain("marker=c-1");
    });

    it("merges a store-reported list with the door's once, case-insensitively", async () => {
      const host = await fakeHost(() => ({
        status: 201,
        body: { marker: { id: "c-9" }, versionId: "v3", unresolvedMentions: [{ name: "kenji watanabe" }, { name: "Ola" }] },
      }));
      const written = value(await client(host.origin).callTool("add_comment", { ...base, text: "hi", mentions: [{ name: "Kenji Watanabe" }] }));
      expect(written["unresolvedMentions"]).toEqual([{ name: "Kenji Watanabe" }, { name: "Ola" }]);
    });

    it("a stale add_comment rebased once still carries unresolvedMentions", async () => {
      const stale = { code: "precondition_failed", action: "repull_reapply", message: "changed", retryable: false };
      const host = await fakeHost((req) => {
        if (req.method === "POST" && (req.body as { baseVersionId: string }).baseVersionId === "v1") return { status: 412, body: stale };
        if (req.method === "POST") return { status: 201, body: { marker: { id: "c-2" }, versionId: "v3" } };
        if (req.url.includes("versionId=v1")) return { status: 200, body: { encoding: "text", content: "Some prose here.\n" } };
        return { status: 200, body: textRead() };
      });
      const written = value(
        await client(host.origin).callTool("add_comment", { ...base, baseVersionId: "v1", text: "hi", mentions: [{ name: "Kenji Watanabe" }] })
      );
      expect(written).toMatchObject({ rebasedFrom: "v1", unresolvedMentions: [{ name: "Kenji Watanabe" }] });
    });
  });

  it("a stale write that cannot be rebased answers the write-tool recovery envelope", async () => {
    const stale = { code: "precondition_failed", action: "repull_reapply", message: "changed", retryable: false };
    const host = await fakeHost((req) => (req.method === "PATCH" ? { status: 412, body: stale } : { status: 200, body: textRead() }));
    const result = await client(host.origin).callTool("set_marker_status", { workspaceId: "w", path: "a.md", baseVersionId: "v1", markerId: "c-1", status: "resolved" });
    expect(result.isError).toBe(true);
    expect(value(result)).toMatchObject({ code: "precondition_failed" });
    expect(String(value(result)["message"])).toContain("baseVersionId");
  });

  it("refuses what a token cannot do before any request: tools with no REST door", async () => {
    const host = await fakeHost(() => ({ status: 500 }));
    const c = client(host.origin);
    for (const [name, args] of [
      ["get_health", {}],
      ["register_workspace", { path: "/tmp" }],
    ] as const) {
      const result = await c.callTool(name, args as Record<string, unknown>);
      expect(result.isError).toBe(true);
      expect(value(result)).toMatchObject({ code: "forbidden", reason: "api_token_not_permitted" });
    }
    expect(host.seen).toHaveLength(0);
    // Phase 4: the decision verbs reach the server, which decides.
    for (const name of ["approve_doc", "rename_doc", "rollback_doc", "request_sign_off"]) expect(HOSTED_TOOLS.has(name), name).toBe(true);
    // `doc delete` is the hand-written verb, never the tool.
    expect(HOSTED_TOOLS.has("delete_doc")).toBe(false);
  });

  it("#1586: ws create is refused before any request and names the web app", async () => {
    const host = await fakeHost(() => ({ status: 500 }));
    const result = await client(host.origin).callTool("create_workspace", { name: "tidepool" });
    expect(result.isError).toBe(true);
    expect(value(result)).toMatchObject({ code: "forbidden", reason: "api_token_not_permitted" });
    expect(String(value(result)["detail"])).toContain("create the workspace in the DraftMesh web app");
    expect(host.seen).toHaveLength(0);
    expect(HOSTED_TOOLS.has("create_workspace")).toBe(false);
  });

  it("dispatches exactly HOSTED_TOOLS, the list the skill's CLI reference is rendered from (#1407, #672)", async () => {
    // A tool outside the set is refused before any request; one inside it
    // reaches the host. Holds the client's dispatch table and packages/mcp's
    // HOSTED_CLI_TOOLS in step both ways.
    const host = await fakeHost(() => ({ status: 404, body: { code: "not_found", message: "no" } }));
    const c = client(host.origin);
    const unavailable = /is not available to the DraftMesh CLI/;
    for (const descriptor of TOOL_DESCRIPTORS) {
      const before = host.seen.length;
      const result = await c.callTool(descriptor.name, { workspaceId: "w", path: "a.md", baseVersionId: "v", markerId: "m", versionId: "v", query: "q", mode: "text", anchor: { quote: "x" }, op: "delete", text: "t", prompt: "p", answer: "a", status: "resolved", action: "accept", content: "c", contentHash: "h", summary: "s", name: "n", assignedTo: { name: "Ana" } });
      const refusedHere = JSON.stringify(result).match(unavailable) !== null;
      if (HOSTED_TOOLS.has(descriptor.name)) {
        expect(refusedHere, descriptor.name).toBe(false);
        expect(host.seen.length, `${descriptor.name} reached the host`).toBeGreaterThan(before);
      } else {
        expect(host.seen.length, `${descriptor.name} made no request`).toBe(before);
      }
    }
  });

  it("keeps the token gate's own wording on a 401 and says what to check", async () => {
    const refusal = { code: "unauthorized", action: "sign_in", message: "This agent credential is not valid.", retryable: false };
    const host = await fakeHost(() => ({ status: 401, body: refusal }));
    const withToken = value(await client(host.origin).callTool("list_docs", { workspaceId: "w" }));
    expect(withToken["message"]).toContain("This agent credential is not valid.");
    expect(withToken["message"]).toContain("DRAFTMESH_API_TOKEN");
    expect(JSON.stringify(withToken)).not.toContain(PAT);
    const bare = value(await client(host.origin, null).callTool("list_docs", { workspaceId: "w" }));
    expect(bare["message"]).toContain("network secret for 127.0.0.1");
  });

  it("#1182: a tokenless 401 names the two variables and never says to sign in to sync", async () => {
    const reauth = { code: "unauthorized", action: "reauth", message: "Please sign in again to continue", retryable: false };
    const host = await fakeHost(() => ({ status: 401, body: reauth }));
    const bare = value(await client(host.origin, null).callTool("list_docs", { workspaceId: "w" }));
    expect(bare["code"]).toBe("unauthorized");
    expect(bare["message"]).not.toContain("sign in");
    expect(bare["message"]).toContain("DRAFTMESH_API_TOKEN");
    expect(bare["message"]).toContain("DRAFTMESH_API_ORIGIN");
    const html = await fakeHost(() => ({ status: 401, body: "<html>no</html>", contentType: "text/html" }));
    const proxied = value(await client(html.origin, null).callTool("list_docs", { workspaceId: "w" }));
    expect(proxied["code"]).toBe("unauthorized");
    expect(proxied["message"]).not.toContain("sign in");
    expect(proxied["message"]).toContain("DRAFTMESH_API_TOKEN");
  });

  it("reads a non-DraftMesh refusal (a proxy's HTML page) as the matching envelope", async () => {
    const host = await fakeHost(() => ({ status: 403, body: "<html>blocked</html>", contentType: "text/html" }));
    const result = await client(host.origin).callTool("list_docs", { workspaceId: "w" });
    expect(result.isError).toBe(true);
    expect(value(result)).toMatchObject({ code: "forbidden" });
    expect(String(value(result)["detail"])).toContain("without a DraftMesh error body");
  });

  it("save_doc: whole text saves only, answered without contentHash like the MCP door", async () => {
    const host = await fakeHost(() => ({ status: 200, body: { versionId: "v3", contentHash: "sha256:y" } }));
    const saved = value(await client(host.origin).callTool("save_doc", { workspaceId: "w", path: "a.md", baseVersionId: "v2", content: "new" }));
    expect(host.seen[0]).toMatchObject({ method: "PUT", url: "/v1/workspaces/w/docs/a.md", body: { baseVersionId: "v2", content: "new" } });
    expect(saved["contentHash"]).toBeUndefined();
    expect(saved["versionId"]).toBe("v3");
    expect(saved["uiUrl"]).toContain("doc=a.md");
    const partial = await client(host.origin).callTool("save_doc", { workspaceId: "w", path: "a.md", baseVersionId: "v2", section: "intro", content: "x" });
    expect(partial.isError).toBe(true);
    expect(host.seen).toHaveLength(1);
    // An image answers with its content hash and no link, as on the MCP door.
    const image = value(await client(host.origin).callTool("save_doc", { workspaceId: "w", path: "img/a.png", baseVersionId: "", contentBase64: "iVBORw==" }));
    expect(image).toEqual({ versionId: "v3", contentHash: "sha256:y" });
  });

  it("#1248: a not_found names the caller's own path and workspace, as the MCP door does", async () => {
    const notFound = { code: "not_found", action: "not_found", message: "Not found", retryable: false };
    const host = await fakeHost(() => ({ status: 404, body: notFound }));
    const doc = await client(host.origin).callTool("read_doc", { workspaceId: "w1", path: "nope.md" });
    expect(doc.isError).toBe(true);
    expect(value(doc)).toEqual({ ...notFound, message: "Not found: path nope.md, workspace w1." });
    // An unknown workspace reads like a hidden one: only the id the caller sent.
    const ws = value(await client(host.origin).callTool("list_docs", { workspaceId: "ghost" }));
    expect(ws).toMatchObject({ code: "not_found", message: "Not found: workspace ghost." });
    // A marker is named first, then path and workspace.
    const marker = value(
      await client(host.origin).callTool("reply_to_marker", { workspaceId: "w1", path: "a.md", baseVersionId: "v1", markerId: "m-9", text: "hi" })
    );
    expect(marker["message"]).toBe("Not found: marker m-9, path a.md, workspace w1.");
    // Other refusals are untouched.
    const forbidden = { code: "forbidden", action: "forbidden", message: "No", retryable: false };
    const refusing = await fakeHost(() => ({ status: 403, body: forbidden }));
    expect(value(await client(refusing.origin).callTool("read_doc", { workspaceId: "w1", path: "a.md" }))["message"]).not.toContain("a.md");
  });

  it("decide_suggestion reshapes the REST answer into the MCP metadata", async () => {
    const host = await fakeHost(() => ({ status: 200, body: { versionId: "v4", content: "# Doc\n" } }));
    const decided = value(
      await client(host.origin).callTool("decide_suggestion", { workspaceId: "w", path: "a.md", baseVersionId: "v3", markerId: "s-1", action: "reject", includeContent: false })
    );
    expect(host.seen[0]).toMatchObject({ method: "PATCH", url: "/v1/workspaces/w/docs/a.md/markers/s-1", body: { baseVersionId: "v3", action: "reject" } });
    expect(decided).toMatchObject({ versionId: "v4", decision: "rejected", markerId: "s-1" });
    expect(decided["content"]).toBeUndefined();
    expect(String(decided["contentHash"])).toMatch(/^sha256:/);
  });
});

describe("hosted door: reject reason and choice because (#1171, #1173)", () => {
  it("decide_suggestion sends a trimmed reject reason and echoes it", async () => {
    const host = await fakeHost(() => ({ status: 200, body: { versionId: "v4", content: "# Doc\n" } }));
    const decided = value(
      await client(host.origin).callTool("decide_suggestion", {
        workspaceId: "w", path: "a.md", baseVersionId: "v3", markerId: "s-1", action: "reject",
        reason: "  Out of scope for v1 ", includeContent: false,
      })
    );
    expect(host.seen[0]).toMatchObject({
      method: "PATCH",
      url: "/v1/workspaces/w/docs/a.md/markers/s-1",
      body: { baseVersionId: "v3", action: "reject", reason: "Out of scope for v1" },
    });
    expect(decided).toMatchObject({ decision: "rejected", markerId: "s-1", reason: "Out of scope for v1" });
  });

  it("decide_suggestion sends no reason key for a blank reason", async () => {
    const host = await fakeHost(() => ({ status: 200, body: { versionId: "v4", content: "# Doc\n" } }));
    const decided = value(
      await client(host.origin).callTool("decide_suggestion", {
        workspaceId: "w", path: "a.md", baseVersionId: "v3", markerId: "s-1", action: "reject", reason: "  ",
      })
    );
    expect(host.seen[0]!.body).toEqual({ baseVersionId: "v3", action: "reject" });
    expect(decided).not.toHaveProperty("reason");
  });

  it("decide_suggestion refuses an accept with a reason before any request", async () => {
    const host = await fakeHost(() => ({ status: 200, body: { versionId: "v4", content: "# Doc\n" } }));
    const result = await client(host.origin).callTool("decide_suggestion", {
      workspaceId: "w", path: "a.md", baseVersionId: "v3", markerId: "s-1", action: "accept", reason: "because",
    });
    expect(result.isError).toBe(true);
    expect(value(result)).toMatchObject({ code: "bad_request" });
    expect(JSON.stringify(value(result))).toContain("reason applies only to reject");
    expect(host.seen).toHaveLength(0);
  });

  it("answer_question composes the choice label and the because line into one resolving PATCH", async () => {
    const question = { type: "question", id: "q-1", status: "open", anchor: "prose", payload: { prompt: "?", options: ["Slips — new date below"] } };
    const host = await fakeHost((req) =>
      req.method === "PATCH"
        ? { status: 200, body: { marker: { id: "q-1", type: "question" }, versionId: "v3" } }
        : { status: 200, body: textRead({ markers: [question] }) }
    );
    await client(host.origin).callTool("answer_question", {
      workspaceId: "w", path: "a.md", baseVersionId: "v2", markerId: "q-1",
      text: "Slips — new date below", because: " Dec 1 ",
    });
    const patch = host.seen.find((req) => req.method === "PATCH");
    expect(patch?.body).toMatchObject({
      baseVersionId: "v2",
      addReply: { text: "Slips — new date below\n\nDec 1" },
      status: "resolved",
    });
  });

  it("the CLI projects --reason and --because from the schemas", async () => {
    const question = { type: "question", id: "q-1", status: "open", anchor: "prose", payload: { prompt: "?" } };
    const host = await fakeHost((req) => {
      if (req.method === "PATCH" && req.url.endsWith("/markers/s-1")) return { status: 200, body: { versionId: "v4", content: "# Doc\n" } };
      if (req.method === "PATCH") return { status: 200, body: { marker: { id: "q-1", type: "question" }, versionId: "v3" } };
      return { status: 200, body: textRead({ markers: [question] }) };
    });
    const seams: RunVerbSeams = {
      env: { DRAFTMESH_WS: "w" }, cwd: "/tmp", stateDir: await hostedStateDir(host.origin), agentName: "test",
      realpath: async (p) => p, writeFile: vi.fn(async () => {}), readFile: vi.fn(async () => ""),
      readStdin: async () => "", now: () => new Date(),
      connect: async (agentName) => createHostedToolClient({ target: { origin: host.origin, token: PAT, source: "env" }, agentName, env: {} }),
      log: vi.fn(), warn: vi.fn(), write: vi.fn(),
    };
    expect(
      await runCliVerb(["decide", "a.md", "s-1", "reject", "--base-version-id", "v3", "--reason", "Out of scope"], seams)
    ).toEqual({ exitCode: 0 });
    expect(host.seen.find((req) => req.url.endsWith("/markers/s-1"))?.body).toEqual({
      baseVersionId: "v3",
      action: "reject",
      reason: "Out of scope",
    });
    expect(
      await runCliVerb(["marker", "answer", "a.md", "q-1", "--base-version-id", "v2", "--text", "Yes", "--because", "Dec 1"], seams)
    ).toEqual({ exitCode: 0 });
    expect(host.seen.find((req) => req.method === "PATCH" && req.url.endsWith("/markers/q-1"))?.body).toMatchObject({
      addReply: { text: "Yes\n\nDec 1" },
      status: "resolved",
    });
  });
});

describe("runCliVerb over the hosted door", () => {
  const listSeams = (origin: string, warn: (line: string) => void, extra: Partial<RunVerbSeams> = {}): RunVerbSeams => ({
    env: {}, cwd: "/tmp", stateDir: "/tmp/unused-hosted-state", agentName: "test",
    realpath: async (p) => p, writeFile: vi.fn(async () => {}), readFile: vi.fn(async () => ""),
    readStdin: async () => "", now: () => new Date(),
    connect: async (agentName) => createHostedToolClient({ target: { origin, token: null, source: "env" }, agentName, env: {} }),
    log: vi.fn(), warn, write: vi.fn(), ...extra,
  });

  it("#1182: doc list with no --ws reports the refused listing, not `ws register`", async () => {
    const host = await fakeHost(() => ({ status: 401, body: { code: "unauthorized", message: "Please sign in again to continue" } }));
    const warn = vi.fn();
    expect(await runCliVerb(["doc", "list"], listSeams(host.origin, warn))).toEqual({ exitCode: 1 });
    const said = warn.mock.calls.map(([line]) => String(line)).join("\n");
    expect(said).toContain("DRAFTMESH_API_TOKEN");
    expect(said).not.toContain("ws register");
    expect(host.seen.map((req) => req.url)).toEqual(["/v1/workspaces"]);
  });

  it("#1182: with no workspace resolved, hosted mode asks for --ws instead of `ws register`", async () => {
    const { HOSTED_NO_WORKSPACE_MESSAGE } = await import("../src/cli/workspace.js");
    const host = await fakeHost(() => ({ status: 200, body: [] }));
    const warn = vi.fn();
    expect(
      await runCliVerb(["doc", "list"], listSeams(host.origin, warn, { noWorkspaceMessage: HOSTED_NO_WORKSPACE_MESSAGE }))
    ).toEqual({ exitCode: 1 });
    expect(warn).toHaveBeenCalledWith(HOSTED_NO_WORKSPACE_MESSAGE);
    expect(HOSTED_NO_WORKSPACE_MESSAGE).not.toContain("ws register");
  });

  it("doc read --raw prints the document bytes exactly (issue acceptance: same verbs, same output)", async () => {
    const doc = '# T\r\n\n😀 "q" \\ x\n<!-- @draftmesh{"type":"comment","id":"c-1","anchor":"x","status":"open"} -->\nEnd';
    const host = await fakeHost(() => ({ status: 200, body: textRead({ content: doc }) }));
    const write = vi.fn();
    const warn = vi.fn();
    const seams: RunVerbSeams = {
      env: { DRAFTMESH_WS: "w" }, cwd: "/tmp", stateDir: await hostedStateDir(host.origin), agentName: "test",
      realpath: async (p) => p, writeFile: vi.fn(async () => {}), readFile: vi.fn(async () => ""),
      readStdin: async () => "", now: () => new Date(),
      connect: async (agentName) => createHostedToolClient({ target: { origin: host.origin, token: PAT, source: "env" }, agentName, env: {} }),
      log: vi.fn(), warn, write,
    };
    expect(await runCliVerb(["doc", "read", "a.md", "--raw"], seams)).toEqual({ exitCode: 0 });
    expect(Buffer.from(write.mock.calls[0]![0] as string, "utf8").equals(Buffer.from(doc, "utf8"))).toBe(true);
    expect(warn).toHaveBeenCalledWith("versionId: v2");
  });

  it("doc read --out then doc save --from round-trips the base through the hosted ledger, with realistic cloud rows", async () => {
    // Review finding: cloud rows' `path` is a display name; unmarked, the
    // --out guard realpath'd it and refused every scratch copy.
    const host = await fakeHost((req) => {
      if (req.url === "/v1/workspaces") return { status: 200, body: [{ ws: "w", path: "DraftMesh Docs" }] };
      if (req.method === "PUT") return { status: 200, body: { versionId: "v3", contentHash: "sha256:z" } };
      return { status: 200, body: textRead() };
    });
    const files = new Map<string, string>();
    const dir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "dm-hosted-rt-"));
    const stateDir = path.join(dir, "state");
    const seams: RunVerbSeams = {
      env: {}, cwd: dir, stateDir, agentName: "test",
      realpath: async (p) => fsPromises.realpath(p),
      writeFile: async (p, content) => { files.set(p, content); await fsPromises.writeFile(p, content, "utf8"); },
      readFile: async (p) => fsPromises.readFile(p, "utf8"),
      readStdin: async () => "", now: () => new Date(),
      connect: async (agentName) => createHostedToolClient({ target: { origin: host.origin, token: PAT, source: "env" }, agentName, env: {} }),
      log: vi.fn(), warn: vi.fn(), write: vi.fn(),
    };
    try {
      const out = path.join(dir, "a.md");
      expect(await runCliVerb(["doc", "read", "a.md", "--ws", "w", "--out", out], seams)).toEqual({ exitCode: 0 });
      expect(files.get(out)).toBe(DOC);
      await fsPromises.writeFile(out, `${DOC}More.\n`, "utf8");
      expect(await runCliVerb(["doc", "save", "a.md", "--ws", "w", "--from", out], seams)).toEqual({ exitCode: 0 });
      const put = host.seen.find((req) => req.method === "PUT")!;
      expect(put.body).toMatchObject({ baseVersionId: "v2", content: `${DOC}More.\n` });
      // And --ws by display name reaches the id.
      expect(await runCliVerb(["doc", "read", "a.md", "--ws", "DraftMesh Docs", "--json", "--fields", "versionId"], seams)).toEqual({ exitCode: 0 });
    } finally {
      await fsPromises.rm(dir, { recursive: true, force: true });
    }
  });
});

/** Dispatch `selection` as runCliMain would, once it has ruled out help, version and unknown. */
function dispatch(selection: Parameters<typeof dispatchHostedCommand>[0]): Promise<void> {
  return dispatchHostedCommand(selection, parseCliCommand(selection.argv) as HostedCommand);
}

describe("dispatchHostedCommand", () => {
  let error: MockInstance<typeof console.error>;
  let log: MockInstance<typeof console.log>;
  const savedExitCode = process.exitCode;
  beforeEach(() => {
    vi.stubEnv("DRAFTMESH_AGENT_NAME", "");
    error = vi.spyOn(console, "error").mockImplementation(() => {});
    log = vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    error.mockRestore();
    log.mockRestore();
    vi.unstubAllEnvs();
    process.exitCode = savedExitCode;
  });

  const hosted = (argv: string[]) => ({ kind: "hosted" as const, argv, target: { origin: "https://a.example", token: PAT, source: "env" as const } });

  it("runs login against the selected site, and logout on the stored login alone (#1407)", async () => {
    const stateDir = await fsPromises.mkdtemp(path.join(os.tmpdir(), "draftmesh-hosted-login-"));
    vi.stubEnv("DRAFTMESH_STATE_DIR", stateDir);
    vi.stubEnv("DRAFTMESH_NO_BROWSER", "1");
    const mocked = vi.mocked(runLogin);
    mocked.mockClear();
    const seen: string[] = [];
    const server = http.createServer((request, response) => {
      seen.push(`${request.method} ${request.url}`);
      response.writeHead(501, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: "feature.unavailable" }));
    });
    server.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
    try {
      const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      // The selected site is the one login signs in to.
      process.exitCode = undefined;
      await dispatch({ kind: "hosted", argv: ["login"], target: { origin, token: PAT, source: "env" } });
      expect(process.exitCode).toBe(0);
      expect(mocked).toHaveBeenCalledTimes(1);
      expect(mocked.mock.calls[0]![0]).toEqual({ origin, openBrowser: true, json: false });
      // login's own --origin wins over the selection; its flags pass through.
      await dispatch({
        kind: "hosted",
        argv: ["login", "--origin", origin, "--no-browser", "--json"],
        target: { origin: "https://a.example", token: PAT, source: "env" },
      });
      expect(mocked.mock.calls[1]![0]).toEqual({ origin, openBrowser: false, json: true });
      // --capability is gone: a usage error, and login never runs.
      process.exitCode = undefined;
      await dispatch(hosted(["login", "--capability", "edit"]));
      expect(process.exitCode).toBe(2);
      expect(String(error.mock.calls.at(-1)?.[0])).toContain("--capability is no longer supported");
      expect(mocked).toHaveBeenCalledTimes(2);
      expect(seen).toEqual([]);
      await expect(fsPromises.readdir(stateDir)).resolves.toEqual([]);
      // logout (the real runLogout) with nothing stored sends nothing, whatever the selection.
      process.exitCode = undefined;
      await dispatch(hosted(["logout"]));
      expect(process.exitCode).toBe(0);
      expect(seen).toEqual([]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fsPromises.rm(stateDir, { recursive: true, force: true });
    }
  });

  it("asks for a site when none is configured, and reports a bad origin from the environment", async () => {
    await dispatch({ kind: "unconfigured", argv: ["ws", "list"] });
    expect(process.exitCode).toBe(2);
    expect(error).toHaveBeenLastCalledWith(NOT_CONFIGURED_MESSAGE);
    process.exitCode = undefined;
    await dispatch({ kind: "invalid", argv: ["ws", "list"], message: "bad origin", source: "env" });
    expect(process.exitCode).toBe(2);
    expect(error).toHaveBeenLastCalledWith("bad origin");
  });

  it("never reaches the removed `memory` group: it parses as an unknown command", () => {
    expect(parseCliCommand(["memory"])).toBe("unknown");
    expect(parseCliCommand(["memory", "recall"])).toBe("unknown");
  });

  it("keeps hosted read ledgers out of ~/.draftmesh, per origin, in a directory only this user can enter", async () => {
    const base = await fsPromises.mkdtemp(path.join(os.tmpdir(), "dm-ledger-"));
    try {
      const env = { XDG_RUNTIME_DIR: base };
      const a = await hostedStateDir("https://a.example", env);
      expect(a.startsWith(base)).toBe(true);
      expect(a).not.toContain(".draftmesh");
      expect(a).not.toBe(await hostedStateDir("https://b.example", env));
      if (process.platform !== "win32") {
        // Another user's (or a loosened) directory is not trusted: a fresh private one instead.
        const root = path.dirname(a);
        await fsPromises.chmod(root, 0o777);
        const fallback = await hostedStateDir("https://a.example", env);
        expect(fallback.startsWith(root)).toBe(false);
        await fsPromises.rm(fallback, { recursive: true, force: true });
      }
    } finally {
      await fsPromises.rm(base, { recursive: true, force: true });
    }
  });

  it("formats whoami with the token's ceiling when the host serves it", () => {
    const text = formatHostedWhoami(
      { origin: "https://a.example", token: PAT, source: "env" },
      { principalId: "user_1", displayName: "Ana", principalKind: "user", apiToken: { name: "Sandbox", workspaceId: "ws_1", capability: "suggest", expiresAt: "2026-11-17T00:00:00.000Z" } }
    );
    expect(text).toContain("Acting as Ana (user user_1).");
    expect(text).toContain('Token "Sandbox": suggest capability, bound to workspace ws_1, expires 2026-11-17T00:00:00.000Z.');
    expect(text).not.toContain(PAT);
  });
});

// ---------------------------------------------------------------------------
// #1169 D5/D8: the write identity a token stamps, and the assignment guard
// ---------------------------------------------------------------------------

const BOUND_AGENT = { id: "agt_1", principalId: "prn_jig", name: "Jig — Tomasz Nowak" };
const identityBody = (agent: typeof BOUND_AGENT | null) => ({
  principalId: "user_1",
  displayName: "Tomasz Nowak",
  principalKind: "user",
  apiToken: { name: "Tomasz terminal", workspaceId: null, capability: "edit", agent },
});
const NOTICE = "does not rename hosted work";

describe("hosted write identity (#1169 D8)", () => {
  const target: HostedTarget = { origin: "https://a.example", token: PAT, source: "env" };

  it("whoami says who writes: the bound agent on behalf of its person, or the token's own label", () => {
    expect(formatHostedWhoami(target, identityBody(BOUND_AGENT))).toContain(
      "Writes appear as: Jig — Tomasz Nowak (AI) on behalf of Tomasz Nowak"
    );
    const unbound = formatHostedWhoami(target, identityBody(null));
    expect(unbound).toContain("Writes appear as: Tomasz terminal (API token)");
    expect(unbound).not.toContain("(AI)");
    // No token at all (a registered agent's credential): no line.
    expect(formatHostedWhoami(target, { principalId: "a", displayName: "Bot", principalKind: "agent" })).not.toContain("Writes appear as");
  });

  it("reads a declared name from the flag first, then the variable, never from a harness sniff", () => {
    expect(declaredAgentName(["whoami", "--agent", "Jig"], { DRAFTMESH_AGENT_NAME: "Other" })).toEqual({ name: "Jig", source: "flag" });
    expect(declaredAgentName(["whoami", "--agent=Jig"], {})).toEqual({ name: "Jig", source: "flag" });
    expect(declaredAgentName(["whoami"], { DRAFTMESH_AGENT_NAME: " Other " })).toEqual({ name: "Other", source: "env" });
    expect(declaredAgentName(["whoami"], { CLAUDECODE: "1" })).toBeNull();
  });

  it("notes a mismatched or unbound --agent once, and not when it names the bound agent", () => {
    const notices = (text: string) => text.split(NOTICE).length - 1;
    const mismatch = formatHostedWhoami(target, identityBody(BOUND_AGENT), { name: "Claude", source: "flag" });
    expect(notices(mismatch)).toBe(1);
    expect(mismatch).toContain('--agent "Claude" does not rename hosted work');
    expect(mismatch).toContain("Account → API tokens");
    const unbound = formatHostedWhoami(target, identityBody(null), { name: "Jig", source: "env" });
    expect(notices(unbound)).toBe(1);
    expect(unbound).toContain('DRAFTMESH_AGENT_NAME="Jig"');
    for (const name of ["Jig", "Jig — Tomasz Nowak"]) {
      expect(formatHostedWhoami(target, identityBody(BOUND_AGENT), { name, source: "flag" })).not.toContain(NOTICE);
    }
  });

  describe("through dispatch", () => {
    let error: MockInstance<typeof console.error>;
    let log: MockInstance<typeof console.log>;
    let stdout: MockInstance<typeof process.stdout.write>;
    const savedExitCode = process.exitCode;
    beforeEach(() => {
      vi.stubEnv("DRAFTMESH_AGENT_NAME", "");
      error = vi.spyOn(console, "error").mockImplementation(() => {});
      log = vi.spyOn(console, "log").mockImplementation(() => {});
      stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    });
    afterEach(() => {
      error.mockRestore();
      log.mockRestore();
      stdout.mockRestore();
      vi.unstubAllEnvs();
      process.exitCode = savedExitCode;
    });
    const said = () => [...error.mock.calls, ...log.mock.calls].map(([line]) => String(line)).join("\n");
    const at = (origin: string, argv: string[]) => ({ kind: "hosted" as const, argv, target: { origin, token: PAT, source: "env" as const } });

    it("whoami prints the write identity and the --agent notice once", async () => {
      const host = await fakeHost(() => ({ status: 200, body: identityBody(BOUND_AGENT) }));
      await expect(dispatch(at(host.origin, ["whoami", "--agent", "Claude"]))).resolves.toBeUndefined();
      expect(process.exitCode).toBe(0);
      expect(said()).toContain("Writes appear as: Jig — Tomasz Nowak (AI) on behalf of Tomasz Nowak");
      expect(said().split(NOTICE).length - 1).toBe(1);
      error.mockClear();
      log.mockClear();
      await dispatch(at(host.origin, ["whoami", "--json", "--agent", "Claude"]));
      const json = JSON.parse(String(log.mock.calls[0]![0])) as Record<string, unknown>;
      expect(json).toMatchObject({ writesAs: "Jig — Tomasz Nowak (AI) on behalf of Tomasz Nowak" });
      expect(String(json["agentNotice"])).toContain(NOTICE);
    });

    it("adds no notice, and no identity read, to a document verb", async () => {
      const host = await fakeHost(() => ({ status: 200, body: { docs: [], nextCursor: null } }));
      await dispatch(at(host.origin, ["doc", "list", "--ws", "w", "--agent", "Claude"]));
      expect(said()).not.toContain(NOTICE);
      expect(host.seen.map((req) => req.url)).not.toContain("/v1/identity");
      expect(host.seen.some((req) => req.url.startsWith("/v1/workspaces/w/docs"))).toBe(true);
    });
  });
});

describe("hosted assignment (Phase 4: the server decides)", () => {
  const ask = { workspaceId: "w", path: "a.md", baseVersionId: "v2", anchor: { quote: "Some prose" }, prompt: "Ship it?", assignedTo: { name: "Kenji", principalId: "user_kenji" } };

  it("an unassigned question never reads identity", async () => {
    const host = await fakeHost((req) => (req.method === "POST" ? { status: 201, body: { versionId: "v3", marker: { id: "q-1" } } } : { status: 200, body: textRead() }));
    const { assignedTo: _unused, ...unassigned } = ask;
    await client(host.origin).callTool("ask_question", unassigned);
    expect(host.seen.map((req) => req.url)).not.toContain("/v1/identity");
  });
});
