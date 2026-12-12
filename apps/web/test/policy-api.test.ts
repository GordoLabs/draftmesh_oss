import { describe, expect, it, vi } from "vitest";
import type { DaemonRequest } from "../src/connection/connection-store";
import {
  parsePolicyFileView,
  readPolicy,
  writePolicy,
  POLICY_UNAVAILABLE_TEXT,
  POLICY_WORKSPACE_NOT_FOUND_TEXT,
} from "../src/settings/policy-api";

function respond(status: number, body: unknown) {
  return vi.fn(async () =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    }),
  ) as unknown as DaemonRequest & ReturnType<typeof vi.fn>;
}

const VIEW = {
  path: "draftmesh.policy.yml",
  state: "file",
  content: "version: 1\nrules: []\n",
  contentHash: "abc123",
  versionId: "v1",
  policy: { version: 1, rules: [] },
};

describe("readPolicy", () => {
  it("GETs the workspace policy and encodes ?path=", async () => {
    const request = respond(200, VIEW);
    const r = await readPolicy(request, "ws one", "a b/c#d.md");
    expect(r).toEqual({ ok: true, value: VIEW });
    const [path, init] = vi.mocked(request).mock.calls[0]!;
    expect(path).toBe("/v1/workspaces/ws%20one/policy?path=a%20b%2Fc%23d.md");
    expect((init as { method?: string } | undefined)?.method ?? "GET").toBe("GET");
  });

  it("omits the query without a path", async () => {
    const request = respond(200, VIEW);
    await readPolicy(request, "W1");
    expect(vi.mocked(request).mock.calls[0]![0]).toBe("/v1/workspaces/W1/policy");
  });

  it("marks a 404 (route not registered) as unavailable, whatever the body", async () => {
    const r = await readPolicy(respond(404, "Not Found"), "W1");
    expect(r).toEqual({ ok: false, status: 404, code: "not_found", text: POLICY_UNAVAILABLE_TEXT, unavailable: true });
  });

  it("does not call an unknown workspace's not_found envelope 'not available on this server'", async () => {
    const notFound = { code: "not_found", action: "not_found", message: "Not found.", retryable: false };
    const request = vi.fn(async (path: string) =>
      path === "/v1/workspaces"
        ? new Response(JSON.stringify([{ ws: "W1" }]), { status: 200 })
        : new Response(JSON.stringify(notFound), { status: 404 }),
    ) as unknown as DaemonRequest;
    const r = await readPolicy(request, "GONE");
    expect(r).toEqual({ ok: false, status: 404, code: "not_found", text: POLICY_WORKSPACE_NOT_FOUND_TEXT });
    expect("unavailable" in r).toBe(false);
  });

  it("keeps 'not available' for a not_found envelope on a workspace the caller can see (route missing)", async () => {
    const notFound = { code: "not_found", action: "not_found", message: "Not found.", retryable: false };
    const request = vi.fn(async (path: string) =>
      path === "/v1/workspaces"
        ? new Response(JSON.stringify([{ ws: "W1" }]), { status: 200 })
        : new Response(JSON.stringify(notFound), { status: 404 }),
    ) as unknown as DaemonRequest;
    expect(await readPolicy(request, "W1")).toMatchObject({ unavailable: true, text: POLICY_UNAVAILABLE_TEXT });
  });

  it("rejects an unknown state as an unexpected answer", async () => {
    const r = await readPolicy(respond(200, { ...VIEW, state: "weird" }), "W1");
    expect(r).toMatchObject({ ok: false, status: 200, text: "Load policy failed: unexpected answer." });
  });
});

describe("writePolicy", () => {
  it("PUTs a body with exactly content and baseContentHash", async () => {
    const request = respond(200, VIEW);
    const r = await writePolicy(request, "W1", { content: "x: 1\n", baseContentHash: null, extra: 1 } as never);
    expect(r.ok).toBe(true);
    const [path, init] = vi.mocked(request).mock.calls[0]!;
    expect(path).toBe("/v1/workspaces/W1/policy");
    const i = init as { method: string; body: string; headers: Record<string, string> };
    expect(i.method).toBe("PUT");
    expect(i.headers["Content-Type"]).toBe("application/json");
    const body = JSON.parse(i.body) as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(["content", "baseContentHash"]);
    expect(body).toEqual({ content: "x: 1\n", baseContentHash: null });
  });

  it("gives {ok:false, status:412} on a stale base", async () => {
    const r = await writePolicy(respond(412, { code: "precondition_failed", message: "Stale." }), "W1", {
      content: "",
      baseContentHash: "abc",
    });
    expect(r).toMatchObject({ ok: false, status: 412 });
  });
});

describe("parsePolicyFileView", () => {
  it("is strict on state and the required fields", () => {
    expect(parsePolicyFileView({ ...VIEW, state: undefined })).toBeNull();
    expect(parsePolicyFileView({ ...VIEW, contentHash: 3 })).toBeNull();
    expect(parsePolicyFileView({ ...VIEW, path: null })).toBeNull();
  });

  it("drops malformed optional fields instead of rejecting", () => {
    const v = parsePolicyFileView({ ...VIEW, error: 7, forPath: "nope" });
    expect(v).not.toBeNull();
    expect(v!.error).toBeUndefined();
    expect(v!.forPath).toBeUndefined();
    const w = parsePolicyFileView({
      ...VIEW,
      state: "invalid",
      error: "bad",
      forPath: { path: "a.md", requirements: [{ ruleIndex: 0, actions: ["approve"] }, { nope: true }] },
    });
    expect(w!.error).toBe("bad");
    expect(w!.forPath).toEqual({ path: "a.md", requirements: [{ ruleIndex: 0, actions: ["approve"] }] });
  });
});
