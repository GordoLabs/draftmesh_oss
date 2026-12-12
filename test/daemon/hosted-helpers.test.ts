// The hosted test host itself (#1407 Wave D): it boots `composeHost` with no
// Postgres, serves the same-origin discovery endpoint, and serves seeded
// content back through the real /v1 doc routes and BackendDocStore.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hostRequest } from "../../apps/daemon/test/compose-host-fixture.js";
import { startHostedTestHost, type HostedTestHost } from "./hosted-helpers.js";

describe("startHostedTestHost", () => {
  let host: HostedTestHost;

  beforeAll(async () => {
    host = await startHostedTestHost();
  });

  afterAll(async () => {
    await host.close();
  });

  it("boots and serves the same-origin discovery endpoint", async () => {
    const res = await hostRequest({ port: host.port, path: "/__draftmesh/discovery" });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ token: host.token, sameOrigin: true, port: host.port });
  });

  it("reads back a seeded document through GET /v1/workspaces/{ws}/docs/{path}", async () => {
    const ws = await host.createWorkspace("Seeded");
    const content = "# Hello\n\nSeeded body.\n";
    const { versionId } = await host.seedDoc(ws, "notes/hello.md", content);
    expect(versionId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/); // a version-store id (ULID)

    const res = await host.client("GET", `/v1/workspaces/${ws}/docs/notes/hello.md`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { content: string; versionId: string };
    expect(body.content).toBe(content);
    expect(body.versionId).toBe(versionId);
    expect(await host.readDoc(ws, "notes/hello.md")).toBe(content);
    expect(await host.readDoc(ws, "notes/missing.md")).toBeNull();
  });

  it("successive seeds build history, and a /v1 save lands on the same store", async () => {
    const ws = await host.createWorkspace("History");
    const first = await host.seedDoc(ws, "a.md", "one\n");
    const second = await host.seedDoc(ws, "a.md", "two\n");
    expect(second.versionId).not.toBe(first.versionId);

    const save = await host.client("PUT", `/v1/workspaces/${ws}/docs/a.md`, {
      content: "three\n",
      baseVersionId: second.versionId,
    });
    expect(save.status).toBe(200);
    expect(await host.readDoc(ws, "a.md")).toBe("three\n");

    const history = await host.docStore(ws).history("a.md", { pageSize: 10, cursor: null });
    expect(history.ok).toBe(true);
    if (history.ok) expect(history.value.items.length).toBeGreaterThanOrEqual(3);
  });

  it("lists created workspaces, and an unknown workspace is not_found", async () => {
    const ws = await host.createWorkspace("Listed");
    const list = await host.client("GET", "/v1/workspaces");
    expect(list.status).toBe(200);
    const body = (await list.json()) as Array<{ ws: string; path: string; kind: unknown }>;
    expect(body).toEqual(expect.arrayContaining([expect.objectContaining({ ws, path: "Listed", kind: null })]));

    const missing = await host.client("GET", "/v1/workspaces/01NOPE0000000000000000000/docs/a.md");
    expect(missing.status).toBe(404);
  });

  it("attributes a request with no principal header to the default principal", async () => {
    const res = await fetch(`${host.base}/v1/identity`, {
      headers: { authorization: `Bearer ${host.token}` },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ principalId: host.principal.principalId });
  });

  it("principal: null sends no principal, so the default is never injected", async () => {
    const res = await host.client("GET", "/v1/identity", undefined, { principal: null });
    if (res.status === 200) {
      expect(await res.json()).not.toMatchObject({ principalId: host.principal.principalId });
    } else {
      expect(res.status).toBeGreaterThanOrEqual(400);
    }
  });
});
