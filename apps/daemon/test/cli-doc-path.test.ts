// #1648 review: a `.` / `..` / empty segment in a document path, or `..` as
// a workspace, must never move a request to another file or workspace.
// encodeURIComponent leaves dot segments alone and the URL parser resolves
// them, so the CLI refuses them at parse time (exit 2, nothing sent) and
// again where each request URL is built.
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { dispatchHostedCommand } from "../src/cli/hosted-dispatch.js";
import { docPathProblem, RequestPathRefusedError, requestUrl, workspaceProblem } from "../src/cli/doc-path.js";
import { createHostedToolClient, encodeDocPath } from "../src/cli/hosted-client.js";
import { parseWorkspaceArchiveArgs } from "../src/cli/workspace-archive.js";
import type { HostedTarget } from "../src/cli/hosted-mode.js";

const PAT = "dm_pat_testtoken123";

let server: http.Server | null = null;
const seen: string[] = [];

async function fakeHost(): Promise<string> {
  seen.length = 0;
  server = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    req.resume();
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ code: "not_found", action: "x", message: "Not found.", retryable: false }));
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

afterEach(async () => {
  const closing = server;
  server = null;
  if (closing !== null) {
    closing.closeAllConnections();
    await new Promise<void>((resolve) => closing.close(() => resolve()));
  }
});

/** Paths that would land somewhere other than the file they spell. */
const BAD_PATHS = ["../../other/docs/x.md", "x/../a.md", "./a.md", "..", ".", "x//a.md", "/a.md", "x/"];

describe("the mechanism", () => {
  it("an encoded path keeps its dot segments, and the URL parser resolves them out of the workspace", () => {
    const pathname = `/v1/workspaces/W/docs/${encodeDocPath("../../OTHER/docs/victim.md")}`;
    expect(pathname).toBe("/v1/workspaces/W/docs/../../OTHER/docs/victim.md");
    expect(new URL(pathname, "https://a.example").pathname).toBe("/v1/workspaces/OTHER/docs/victim.md");
    expect(new URL(`/v1/workspaces/${encodeURIComponent("..")}/export`, "https://a.example").pathname).toBe("/v1/export");
  });

  it("docPathProblem refuses dot and empty segments and nothing else", () => {
    for (const path of [...BAD_PATHS, ""]) expect(docPathProblem(path), path).not.toBeNull();
    for (const path of ["a.md", "specs/old one.md", "x/..a.md", "x/a..md", ".hidden/a.md", "x/.../a.md", "résumé – 日本語 #1?.md", "restore", "x/..."]) {
      expect(docPathProblem(path), path).toBeNull();
    }
  });

  it("workspaceProblem refuses only what encoding cannot make safe", () => {
    for (const ws of ["..", ".", "", "  "]) expect(workspaceProblem(ws), ws).not.toBeNull();
    // `/`, `?` and `#` are percent-encoded into the one segment.
    for (const ws of ["01JQ7ZK4XW8TQ2N5HB3RVMCF6D", "Team/Docs", "a?b#c", "...", "DraftMesh Docs"]) expect(workspaceProblem(ws), ws).toBeNull();
    expect(new URL(`/v1/workspaces/${encodeURIComponent("a/../b?x#y")}/docs`, "https://a.example").pathname).toBe("/v1/workspaces/a%2F..%2Fb%3Fx%23y/docs");
  });

  it("requestUrl returns the URL only when the request would arrive at the path as written", () => {
    expect(requestUrl("/v1/workspaces/W%201/docs/a%20b/c.md", "https://a.example").href).toBe("https://a.example/v1/workspaces/W%201/docs/a%20b/c.md");
    expect(requestUrl("/v1/identity", "https://a.example").pathname).toBe("/v1/identity");
    for (const pathname of [
      "/v1/workspaces/W/docs/../../OTHER/docs/victim.md",
      "/v1/workspaces/W/docs/x/../a.md",
      "/v1/workspaces/W/docs/./a.md",
      "/v1/workspaces/../export",
      "/v1/workspaces/W/docs/a.md/markers/..",
      "/v1/workspaces/W/docs/%2e%2e/a.md",
      "/v1/workspaces/W/docs/a.md?versionId=1",
      "/v1/workspaces/W/docs/a.md#x",
      "//evil.example/v1/workspaces/W/docs/a.md",
      "/v2/elsewhere",
      "/doc-frame/x",
    ]) {
      expect(() => requestUrl(pathname, "https://a.example"), pathname).toThrow(RequestPathRefusedError);
    }
  });
});

describe("every document verb refuses the path before any request (exit 2)", () => {
  let error: MockInstance<typeof console.error>;
  let log: MockInstance<typeof console.log>;
  let stdout: MockInstance<typeof process.stdout.write>;
  const savedExitCode = process.exitCode;
  beforeEach(() => {
    vi.stubEnv("DRAFTMESH_AGENT_NAME", "");
    vi.stubEnv("DRAFTMESH_WS", "");
    vi.stubEnv("HTTPS_PROXY", "");
    vi.stubEnv("HTTP_PROXY", "");
    vi.stubEnv("https_proxy", "");
    vi.stubEnv("http_proxy", "");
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

  /** One invocation per verb that takes a document path, `P` standing for the path. */
  const VERBS: ReadonlyArray<readonly string[]> = [
    ["doc", "read", "P"],
    ["doc", "read", "P", "--raw"],
    ["doc", "history", "P"],
    ["doc", "version", "P", "v1"],
    ["doc", "asset", "P"],
    ["doc", "describe", "P"],
    ["doc", "save", "P", "--content", "x", "--base-version-id", "v1"],
    ["doc", "suggest", "P", "--base-version-id", "v1"],
    ["doc", "delete", "P"],
    ["doc", "delete", "P", "--base-version-id", "v1"],
    ["doc", "restore", "P"],
    ["marker", "questions", "P"],
    ["marker", "add", "P", "--base-version-id", "v1"],
    ["marker", "ask", "P", "--base-version-id", "v1"],
    ["marker", "answer", "P", "m1", "--base-version-id", "v1"],
    ["marker", "reply", "P", "m1", "--base-version-id", "v1"],
    ["marker", "status", "P", "m1", "resolved", "--base-version-id", "v1"],
    ["marker", "sign-off", "P"],
    ["decide", "P", "m1", "accept", "--base-version-id", "v1"],
  ];

  it("for a `..`, `.` or empty segment, on every verb", async () => {
    const origin = await fakeHost();
    const target: HostedTarget = { origin, token: PAT, source: "env" };
    for (const verb of VERBS) {
      for (const bad of BAD_PATHS) {
        const argv = [...verb.map((word) => (word === "P" ? bad : word)), "--ws", "W"];
        process.exitCode = undefined;
        error.mockClear();
        await dispatchHostedCommand({ kind: "hosted", argv, target }, "tool");
        const label = argv.join(" ");
        expect(process.exitCode, label).toBe(2);
        expect(String(error.mock.calls.at(-1)?.[0]), label).toMatch(/'\.' or '\.\.' segment|empty segment/);
      }
    }
    expect(seen).toEqual([]);
    expect(log).not.toHaveBeenCalled();
  }, 60_000);

  it("for `..` or `.` as the workspace, on the tool verbs, the delete verbs and the archive verbs", async () => {
    const origin = await fakeHost();
    const target: HostedTarget = { origin, token: PAT, source: "env" };
    for (const ws of ["..", "."]) {
      for (const argv of [
        ["doc", "read", "a.md", "--ws", ws],
        ["doc", "list", "--ws", ws],
        ["doc", "save", "a.md", "--content", "x", "--ws", ws],
        ["marker", "query", "--ws", ws],
        ["doc", "delete", "a.md", "--ws", ws],
        ["doc", "restore", "a.md", "--ws", ws],
        ["ws", "deleted", ws],
        ["ws", "export", ws, "--out", "/nonexistent/x.zip"],
        ["ws", "import", ws, "--from", "/nonexistent/x.zip"],
      ]) {
        process.exitCode = undefined;
        await dispatchHostedCommand({ kind: "hosted", argv, target }, "tool");
        expect(process.exitCode, argv.join(" ")).toBe(2);
      }
    }
    expect(seen).toEqual([]);
    expect(parseWorkspaceArchiveArgs(["ws", "export", "..", "--out", "a.zip"]).ok).toBe(false);
  });

  it("a workspace named in DRAFTMESH_WS is held to the same rule, and nothing is sent", async () => {
    const origin = await fakeHost();
    vi.stubEnv("DRAFTMESH_WS", "..");
    for (const argv of [
      ["doc", "read", "a.md"],
      ["doc", "delete", "a.md"],
      ["ws", "deleted"],
    ]) {
      process.exitCode = undefined;
      await dispatchHostedCommand({ kind: "hosted", argv, target: { origin, token: PAT, source: "env" } }, "tool");
      expect(process.exitCode, argv.join(" ")).not.toBe(0);
      expect(process.exitCode, argv.join(" ")).not.toBeUndefined();
    }
    expect(seen).toEqual([]);
  });

  it("a good path still goes to exactly the workspace and file it names", async () => {
    const origin = await fakeHost();
    process.exitCode = undefined;
    await dispatchHostedCommand({ kind: "hosted", argv: ["doc", "history", "x/..a/b c.md", "--ws", "W/1"], target: { origin, token: PAT, source: "env" } }, "tool");
    expect(seen[0]).toMatch(/^GET \/v1\/workspaces\/W%2F1\/docs\/x\/\.\.a\/b%20c\.md\/history/);
  });
});

describe("the hosted client's own guard (second line: arguments no parser checked)", () => {
  const client = (fetchSpy: ReturnType<typeof vi.fn>) =>
    createHostedToolClient({
      target: { origin: "https://a.example", token: PAT, source: "env" },
      agentName: "Test",
      fetch: fetchSpy as unknown as typeof fetch,
    });

  it("refuses a tool call whose path, workspace or marker id would move the request, without sending it", async () => {
    const fetchSpy = vi.fn(async () => new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }));
    const c = client(fetchSpy);
    for (const [tool, args] of [
      ["read_doc", { workspaceId: "W", path: "../../OTHER/docs/victim.md" }],
      ["read_doc", { workspaceId: "..", path: "a.md" }],
      ["read_history", { workspaceId: "W", path: "x/../a.md" }],
      ["read_doc_version", { workspaceId: "W", path: "./a.md", versionId: "v1" }],
      ["read_asset", { workspaceId: "W", path: "../docs/a.md" }],
      ["describe_doc", { workspaceId: "W", path: ".." }],
      ["list_docs", { workspaceId: ".." }],
      ["query_markers", { workspaceId: ".." }],
      ["save_doc", { workspaceId: "W", path: "../../OTHER/docs/victim.md", content: "x", baseVersionId: "v1" }],
      ["decide_suggestion", { workspaceId: "W", path: "a.md", markerId: "..", action: "accept", baseVersionId: "v1" }],
      ["set_marker_status", { workspaceId: "W", path: "a.md", markerId: "..", status: "resolved", baseVersionId: "v1" }],
    ] as const) {
      const result = await c.callTool(tool, { ...args });
      const label = `${tool} ${JSON.stringify(args)}`;
      expect(result.isError, label).toBe(true);
      expect(JSON.stringify(result.content), label).toContain("Nothing was sent");
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("still sends an ordinary call to the path it names", async () => {
    const fetchSpy = vi.fn(async () => new Response(JSON.stringify({ docs: [], nextCursor: null }), { status: 200, headers: { "Content-Type": "application/json" } }));
    await client(fetchSpy).callTool("list_docs", { workspaceId: "W 1" });
    expect(fetchSpy).toHaveBeenCalledOnce();
    expect(String((fetchSpy.mock.calls[0] as unknown[])[0])).toBe("https://a.example/v1/workspaces/W%201/docs");
  });
});
