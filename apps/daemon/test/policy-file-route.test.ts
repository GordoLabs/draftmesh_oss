/**
 * Phase 4: GET / PUT /v1/workspaces/{ws}/policy over `deps.policyFile`
 * (routes/policy-file.ts). The hosted test host over a real socket, with a
 * fake `PolicyFileSeam`: the route shapes the request and answers the seam's
 * result; every access decision is the seam's (p4-access).
 */
import { afterEach, describe, expect, it } from "vitest";
import type { DocAccessContext, DocResult } from "@draftmesh/engine/docs/doc-store";
import type { PolicyFileSeam, PolicyFileView, PolicyFileWrite } from "@draftmesh/engine/policy/policy-file";
import { startHostedTestHost, type HostedTestHost } from "../../../test/daemon/hosted-helpers.js";

const hosts: HostedTestHost[] = [];
afterEach(async () => {
  while (hosts.length > 0) await hosts.pop()?.close().catch(() => {});
});

const VIEW: PolicyFileView = {
  path: "draftmesh.policy.yml",
  state: "file",
  content: "version: 1\nrules: []\n",
  contentHash: "ab".repeat(32),
  versionId: "v1",
  policy: { version: 1, rules: [] } as unknown as NonNullable<PolicyFileView["policy"]>,
};

interface Calls {
  reads: Array<{ ctx: DocAccessContext; ws: string; opts: { path?: string } | undefined }>;
  writes: Array<{ ctx: DocAccessContext; ws: string; input: PolicyFileWrite }>;
}

function fakeSeam(answer: () => DocResult<PolicyFileView> = () => ({ ok: true, value: VIEW })): { seam: PolicyFileSeam; calls: Calls } {
  const calls: Calls = { reads: [], writes: [] };
  return {
    calls,
    seam: {
      async read(ctx, ws, opts) {
        calls.reads.push({ ctx, ws, opts });
        return answer();
      },
      async write(ctx, ws, input) {
        calls.writes.push({ ctx, ws, input });
        return answer();
      },
    },
  };
}

async function start(seam?: PolicyFileSeam): Promise<HostedTestHost> {
  const host = await startHostedTestHost(seam !== undefined ? { policyFile: seam } : {});
  hosts.push(host);
  return host;
}

const encode = (value: object): string => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
const TOKEN_HEADERS = {
  "x-dm-api-token": encode({ id: "s1", name: "Laptop", workspaceId: null, capability: "edit" }),
};

describe("GET /v1/workspaces/{ws}/policy", () => {
  it("200 with the seam's view; passes the workspace, the caller and `path`", async () => {
    const { seam, calls } = fakeSeam();
    const host = await start(seam);
    const res = await host.client("GET", "/v1/workspaces/ws%201/policy?path=notes/a.md");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(VIEW);
    expect(calls.reads).toHaveLength(1);
    expect(calls.reads[0]!.ws).toBe("ws 1");
    expect(calls.reads[0]!.opts).toEqual({ path: "notes/a.md" });
    expect(calls.reads[0]!.ctx.principalId).toBe(host.principal.principalId);
  });

  it("without `?path=` asks for no path", async () => {
    const { seam, calls } = fakeSeam();
    const host = await start(seam);
    expect((await host.client("GET", "/v1/workspaces/ws1/policy")).status).toBe(200);
    expect(calls.reads[0]!.opts).toEqual({});
  });

  it.each([
    ["empty", "?path="],
    ["over 1024 chars", `?path=${"a".repeat(1025)}`],
    ["holding NUL", "?path=a%00b"],
  ])("400 for a `path` %s, before the seam", async (_label, query) => {
    const { seam, calls } = fakeSeam();
    const host = await start(seam);
    const res = await host.client("GET", `/v1/workspaces/ws1/policy${query}`);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "bad_request" });
    expect(calls.reads).toHaveLength(0);
  });

  it("a token reaches the read (policy-read is allow)", async () => {
    const { seam, calls } = fakeSeam();
    const host = await start(seam);
    const res = await host.client("GET", "/v1/workspaces/ws1/policy", undefined, { headers: TOKEN_HEADERS });
    expect(res.status).toBe(200);
    expect(calls.reads[0]!.ctx.apiToken).toMatchObject({ id: "s1" });
  });

  it("a seam not_found is the 404 envelope", async () => {
    const { seam } = fakeSeam(() => ({ ok: false, error: { code: "not_found" } }));
    const host = await start(seam);
    const res = await host.client("GET", "/v1/workspaces/ws1/policy");
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: "not_found" });
  });
});

describe("PUT /v1/workspaces/{ws}/policy", () => {
  it("200 with the seam's view; hands the strict body to the seam", async () => {
    const { seam, calls } = fakeSeam();
    const host = await start(seam);
    const res = await host.client("PUT", "/v1/workspaces/ws1/policy", { content: "version: 1\n", baseContentHash: null });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(VIEW);
    expect(calls.writes).toEqual([
      { ctx: expect.objectContaining({ principalId: host.principal.principalId }), ws: "ws1", input: { content: "version: 1\n", baseContentHash: null } },
    ]);
  });

  it.each([
    ["an extra key", { content: "", baseContentHash: null, onBehalfOf: "p" }, '"onBehalfOf"'],
    ["a numeric baseContentHash", { content: "", baseContentHash: 5 }, '"baseContentHash"'],
    ["a missing baseContentHash", { content: "" }, '"baseContentHash"'],
    ["a non-string content", { content: 1, baseContentHash: null }, '"content"'],
    ["an array", [], "plain object"],
  ])("400 for %s, naming it, before the seam", async (_label, body, named) => {
    const { seam, calls } = fakeSeam();
    const host = await start(seam);
    const res = await host.client("PUT", "/v1/workspaces/ws1/policy", body);
    expect(res.status).toBe(400);
    const json = (await res.json()) as { code: string; detail: string };
    expect(json.code).toBe("bad_request");
    expect(json.detail).toContain(named);
    expect(calls.writes).toHaveLength(0);
  });

  it("413 for a body over the escaped cap (6 × 64 KiB + 1 KiB)", async () => {
    const { seam, calls } = fakeSeam();
    const host = await start(seam);
    const res = await host.client("PUT", "/v1/workspaces/ws1/policy", { content: "x".repeat(6 * 64 * 1024 + 1024), baseContentHash: null });
    expect(res.status).toBe(413);
    expect(calls.writes).toHaveLength(0);
  });

  it("a 64,000-byte file whose JSON escaping takes the body past 64 KiB + 1 KiB still reaches the seam", async () => {
    const { seam, calls } = fakeSeam();
    const host = await start(seam);
    const line = '  - paths: ["a/b/c/**"]\n'; // 24 bytes: two quotes and a newline to escape
    const content = line.repeat(Math.floor(64_000 / line.length));
    expect(Buffer.byteLength(content, "utf8")).toBeLessThanOrEqual(64 * 1024);
    expect(Buffer.byteLength(JSON.stringify({ content, baseContentHash: null }), "utf8")).toBeGreaterThan(64 * 1024 + 1024);
    const res = await host.client("PUT", "/v1/workspaces/ws1/policy", { content, baseContentHash: null });
    expect(res.status).toBe(200);
    expect(calls.writes).toHaveLength(1);
  });

  it("a seam forbidden is the 403 envelope, its detail kept", async () => {
    const detail = "Only an owner can change this workspace's policy file (draftmesh.policy.yml), in Settings.";
    const { seam } = fakeSeam(() => ({ ok: false, error: { code: "forbidden", detail } }));
    const host = await start(seam);
    const res = await host.client("PUT", "/v1/workspaces/ws1/policy", { content: "", baseContentHash: null });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "forbidden", detail });
  });

  it("a seam precondition_failed is the 412 envelope", async () => {
    const { seam } = fakeSeam(() => ({ ok: false, error: { code: "precondition_failed" } }));
    const host = await start(seam);
    const res = await host.client("PUT", "/v1/workspaces/ws1/policy", { content: "", baseContentHash: "cd".repeat(32) });
    expect(res.status).toBe(412);
    expect(await res.json()).toMatchObject({ code: "precondition_failed" });
  });

  it("a token never reaches the write (policy-write is deny)", async () => {
    const { seam, calls } = fakeSeam();
    const host = await start(seam);
    const res = await host.client("PUT", "/v1/workspaces/ws1/policy", { content: "", baseContentHash: null }, { headers: TOKEN_HEADERS });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "forbidden", reason: "api_token_not_permitted" });
    expect(calls.writes).toHaveLength(0);
  });

  it("any other method is a 405", async () => {
    const { seam } = fakeSeam();
    const host = await start(seam);
    const res = await host.client("DELETE", "/v1/workspaces/ws1/policy");
    expect(res.status).toBe(405);
  });
});

describe("without deps.policyFile", () => {
  it("the routes do not match: the path is the listener's unknown-route 404", async () => {
    const host = await start();
    for (const [method, body] of [["GET", undefined], ["PUT", { content: "", baseContentHash: null }]] as const) {
      const res = await host.client(method, "/v1/workspaces/ws1/policy", body);
      expect(res.status, method).toBe(404);
    }
  });
});
