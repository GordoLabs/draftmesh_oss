// Phase 4 (p4-cli-skill): the CLI's decision verbs over `/v1` — doc approve,
// doc rename, doc rollback, marker sign-off — the lifted client-side
// assignment refusals, `requires` on ask and sign-off, and a `human_required`
// refusal reported faithfully (facts rebuilt, never copied). Against a fake
// `/v1`, as cli-hosted-mode.test.ts does.
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { approvalByline, createHostedToolClient } from "../src/cli/hosted-client.js";
import { hostedStateDir } from "../src/cli/hosted-dispatch.js";
import { runCliVerb } from "../src/cli/verbs.js";
import type { RunVerbSeams } from "../src/cli/verbs.js";

const PAT = "dm_pat_testtoken123";
const AGENT_TOKEN = "dm_agt_testtoken123";

interface Seen {
  method: string;
  url: string;
  body: unknown;
}

type Handler = (req: Seen) => { status: number; body?: unknown };

let server: http.Server | null = null;

async function fakeHost(handler: Handler): Promise<{ origin: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const entry: Seen = { method: req.method ?? "", url: req.url ?? "", body: text === "" ? undefined : JSON.parse(text) };
      seen.push(entry);
      const answer = handler(entry);
      res.writeHead(answer.status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(answer.body ?? null));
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

function client(origin: string, token: string = PAT) {
  return createHostedToolClient({ target: { origin, token, source: "env" }, agentName: "Test Agent", env: {} });
}

function value(result: CallToolResult): Record<string, unknown> {
  const first = result.content[0] as { type: string; text: string };
  return JSON.parse(first.text) as Record<string, unknown>;
}

async function seams(origin: string, token: string = PAT) {
  const log = vi.fn();
  const warn = vi.fn();
  const write = vi.fn();
  const s: RunVerbSeams = {
    env: { DRAFTMESH_WS: "w" }, cwd: "/tmp", stateDir: await hostedStateDir(origin), agentName: "test",
    realpath: async (p) => p, writeFile: vi.fn(async () => {}), readFile: vi.fn(async () => ""),
    readStdin: async () => "", now: () => new Date(),
    connect: async (agentName) => createHostedToolClient({ target: { origin, token, source: "env" }, agentName, env: {} }),
    log, warn, write,
  };
  const printed = () => [...log.mock.calls, ...warn.mock.calls, ...write.mock.calls].map(([line]) => String(line)).join("\n");
  return { seams: s, printed, warn };
}

const approval = (extra: Record<string, unknown> = {}) => ({
  type: "approval",
  id: "ap-1",
  status: "resolved",
  author: "release-bot",
  principalKind: "agent",
  principalId: "agt_release",
  onBehalfOf: { name: "Dana", principalId: "usr_dana" },
  payload: { decision: "approved" },
  ...extra,
});

const approvedBody = (marker: Record<string, unknown> | null = approval()) => ({
  versionId: "v2",
  markerId: "ap-1",
  markerPrincipalId: "agt_release",
  contentHash: "sha256:x",
  resolvedRequestIds: [],
  approvals: marker === null ? [] : [marker],
});

describe("doc approve", () => {
  it("POSTs /approvals with decision approved by default, and prints the byline the answer carries", async () => {
    const host = await fakeHost(() => ({ status: 200, body: approvedBody() }));
    const { seams: s, printed } = await seams(host.origin);
    expect(await runCliVerb(["doc", "approve", "notes.md", "--base-version-id", "v1", "--json"], s)).toEqual({ exitCode: 0 });
    expect(host.seen).toHaveLength(1);
    expect(host.seen[0]!.method).toBe("POST");
    expect(host.seen[0]!.url).toBe("/v1/workspaces/w/docs/notes.md/approvals");
    expect(host.seen[0]!.body).toEqual({ decision: "approved", baseVersionId: "v1" });
    expect(printed()).toContain("Approved by release-bot (agent, for Dana)");
  });

  it("sends --decision changes_requested and --note as given", async () => {
    const host = await fakeHost(() => ({ status: 200, body: approvedBody(approval({ payload: { decision: "changes_requested" } })) }));
    const { seams: s, printed } = await seams(host.origin);
    expect(
      await runCliVerb(["doc", "approve", "notes.md", "--base-version-id", "v1", "--decision", "changes_requested", "--note", "x", "--json"], s)
    ).toEqual({ exitCode: 0 });
    expect(host.seen[0]!.body).toEqual({ decision: "changes_requested", baseVersionId: "v1", note: "x" });
    expect(printed()).toContain("Changes requested by release-bot (agent, for Dana)");
  });

  it("omits the byline when the answer lacks the marker's author or kind: it never invents one", async () => {
    for (const body of [
      approvedBody(null),
      approvedBody(approval({ author: undefined })),
      approvedBody(approval({ principalKind: undefined })),
      approvedBody(approval({ id: "ap-other" })),
      { versionId: "v2", markerId: "ap-1" },
    ]) {
      const host = await fakeHost(() => ({ status: 200, body }));
      const result = await client(host.origin).callTool("approve_doc", { workspaceId: "w", path: "notes.md", baseVersionId: "v1" });
      expect(result.isError).toBeFalsy();
      expect(value(result)).not.toHaveProperty("byline");
      expect(value(result)).toMatchObject({ versionId: "v2", markerId: "ap-1" });
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
  });

  it("names a person's own approval without an agent label", () => {
    expect(
      approvalByline(approvedBody(approval({ author: "Dana", principalKind: "user", principalId: "agt_release", onBehalfOf: undefined })), "approved")
    ).toBe("Approved by Dana");
  });
});

describe("doc rename / doc rollback", () => {
  it("doc rename POSTs the workspace's /rename with from, to and the base", async () => {
    const host = await fakeHost(() => ({ status: 200, body: { from: "a.md", to: "b.md", versionId: "v2" } }));
    const { seams: s } = await seams(host.origin);
    expect(await runCliVerb(["doc", "rename", "a.md", "b.md", "--base-version-id", "v1", "--json"], s)).toEqual({ exitCode: 0 });
    expect(host.seen).toEqual([
      expect.objectContaining({ method: "POST", url: "/v1/workspaces/w/rename", body: { from: "a.md", to: "b.md", baseVersionId: "v1" } }),
    ]);
  });

  it("doc rollback POSTs /rollback with the versionId", async () => {
    const host = await fakeHost(() => ({ status: 200, body: { versionId: "v3", restoredFrom: "v0" } }));
    const { seams: s } = await seams(host.origin);
    expect(await runCliVerb(["doc", "rollback", "a.md", "v0", "--json"], s)).toEqual({ exitCode: 0 });
    expect(host.seen).toEqual([
      expect.objectContaining({ method: "POST", url: "/v1/workspaces/w/docs/a.md/rollback", body: { versionId: "v0" } }),
    ]);
  });
});

describe("marker sign-off and assigned questions", () => {
  it("marker sign-off POSTs a doc-level approval_request with the addressee, note, due date and requires", async () => {
    const host = await fakeHost(() => ({ status: 201, body: { versionId: "v2", marker: { id: "r-1", type: "approval_request" } } }));
    const { seams: s } = await seams(host.origin);
    expect(
      await runCliVerb([
        "marker", "sign-off", "a.md", "--base-version-id", "v1",
        "--assigned-to-json", '{"name":"Dana","principalId":"usr_dana"}',
        "--note", "Ready", "--due-date", "2026-12-24", "--requires", "human", "--json",
      ], s)
    ).toEqual({ exitCode: 0 });
    expect(host.seen).toHaveLength(1);
    expect(host.seen[0]!.url).toBe("/v1/workspaces/w/docs/a.md/markers");
    expect(host.seen[0]!.body).toEqual({
      baseVersionId: "v1",
      anchor: { quote: "", spliceByteOffset: 0 },
      type: "approval_request",
      payload: { note: "Ready", dueDate: "2026-12-24" },
      assignedTo: { name: "Dana", principalId: "usr_dana" },
      requires: "human",
    });
  });

  it("a stale sign-off is reported, never moved onto a version the caller did not read", async () => {
    const stale = { code: "precondition_failed", action: "repull_reapply", message: "changed", retryable: false };
    const host = await fakeHost((req) => (req.method === "POST" ? { status: 412, body: stale } : { status: 200, body: { encoding: "text", content: "# A\n", versionId: "v9", markers: [] } }));
    const result = await client(host.origin).callTool("request_sign_off", { workspaceId: "w", path: "a.md", baseVersionId: "v1", assignedTo: { name: "Dana" } });
    expect(result.isError).toBe(true);
    expect(value(result)).toMatchObject({ code: "precondition_failed" });
    expect(host.seen.map((req) => req.method)).toEqual(["POST"]);
  });

  it("an agent credential's assigned question now reaches the server, with requires; no identity read", async () => {
    const host = await fakeHost(() => ({ status: 201, body: { versionId: "v2", marker: { id: "q-1", type: "question" } } }));
    const { seams: s } = await seams(host.origin, AGENT_TOKEN);
    expect(
      await runCliVerb([
        "marker", "ask", "a.md", "--base-version-id", "v1", "--anchor-json", '{"quote":"prose"}', "--prompt", "Ship it?",
        "--assigned-to-json", '{"name":"Kenji","principalId":"usr_kenji"}', "--requires", "addressee", "--json",
      ], s)
    ).toEqual({ exitCode: 0 });
    expect(host.seen.map((req) => req.url)).toEqual(["/v1/workspaces/w/docs/a.md/markers"]);
    expect(host.seen[0]!.body).toMatchObject({
      type: "question",
      payload: { prompt: "Ship it?" },
      assignedTo: { name: "Kenji", principalId: "usr_kenji" },
      requires: "addressee",
    });
  });

  it("a server's refusal of an assignment is reported as the server gave it", async () => {
    const refusal = { code: "forbidden", action: "none", message: "Not permitted.", retryable: false, detail: "The server's policy refused this assignment." };
    const host = await fakeHost(() => ({ status: 403, body: refusal }));
    const result = await client(host.origin).callTool("ask_question", {
      workspaceId: "w", path: "a.md", baseVersionId: "v1", anchor: { quote: "prose" }, prompt: "?", assignedTo: { name: "Bot" },
    });
    expect(result.isError).toBe(true);
    expect(value(result)).toMatchObject({ code: "forbidden", detail: "The server's policy refused this assignment." });
  });
});

describe("human_required refusals", () => {
  const facts = { source: "request", action: "approve", roles: ["owner", "editor"], markerId: "r-1", requires: "human" };
  const detail = "A person must approve this: sign-off request r-1 requires a human. Owners or editors can do it. Reply in the thread with your reasoning and hand it to them.";
  const refusal = (humanRequired: unknown) => ({
    code: "human_required",
    action: "ask_human",
    message: "A person needs to make this decision. Hand it to them.",
    retryable: false,
    detail,
    humanRequired,
  });

  it("--json carries the rebuilt facts; unknown keys are dropped", async () => {
    const host = await fakeHost(() => ({ status: 403, body: refusal({ ...facts, injected: "x" }) }));
    const { seams: s, printed } = await seams(host.origin);
    expect(await runCliVerb(["doc", "approve", "a.md", "--base-version-id", "v1", "--json"], s)).toEqual({ exitCode: 1 });
    const out = printed();
    expect(out).toContain('"code":"human_required"');
    expect(out).toContain('"humanRequired":{"source":"request","action":"approve","roles":["owner","editor"],"markerId":"r-1","requires":"human"}');
    expect(out).not.toContain("injected");
  });

  it("plain output prints the message and the detail that names who can act", async () => {
    const host = await fakeHost(() => ({ status: 403, body: refusal(facts) }));
    const { seams: s, warn } = await seams(host.origin);
    expect(await runCliVerb(["doc", "approve", "a.md", "--base-version-id", "v1"], s)).toEqual({ exitCode: 1 });
    const said = warn.mock.calls.map(([line]) => String(line)).join("\n");
    expect(said).toContain("A person needs to make this decision.");
    expect(said).toContain("Owners or editors can do it.");
  });

  it("a malformed humanRequired is dropped, from an envelope and from any other body", async () => {
    for (const body of [
      refusal({ source: "made_up", action: "approve", roles: ["owner"] }),
      refusal("owners"),
      { code: "human_required", message: "A person needs to make this decision.", humanRequired: { source: "request", roles: "all" } },
    ]) {
      const host = await fakeHost(() => ({ status: 403, body }));
      const result = await client(host.origin).callTool("rollback_doc", { workspaceId: "w", path: "a.md", versionId: "v0" });
      expect(result.isError).toBe(true);
      expect(value(result)).toMatchObject({ code: "human_required" });
      expect(value(result)).not.toHaveProperty("humanRequired");
      await new Promise<void>((resolve) => server!.close(() => resolve()));
      server = null;
    }
  });

  it("valid facts survive a body that is not a known envelope too, rebuilt", async () => {
    const host = await fakeHost(() => ({ status: 403, body: { code: "human_required", message: "m", humanRequired: { ...facts, extra: 1 } } }));
    const result = await client(host.origin).callTool("rename_doc", { workspaceId: "w", from: "a.md", to: "b.md", baseVersionId: "v1" });
    expect(value(result)["humanRequired"]).toEqual(facts);
  });
});
