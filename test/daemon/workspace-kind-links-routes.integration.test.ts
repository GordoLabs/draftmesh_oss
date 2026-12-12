// #257 D1/D4/D5 over HTTP — the workspace kind end to end through the hosted
// test host (routes → the WorkspaceFactsStore → the rows `GET /v1/workspaces`
// decorates), and the links the facts store holds as they render on a row.
// The link, relate and link-request routes are gone: their paths are unknown.
//
// #1407 Wave D: the local manifest, its lifecycle writer (register, the sync
// toggle, unregister) and the local-assistant switches went with the local
// daemon, and with them every case that pinned them.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type { DocAccessContext } from "@draftmesh/engine/docs/doc-store";
import type { WorkspaceLink, WorkspaceSummary } from "@draftmesh/contracts";
import { createInMemoryWorkspaceFactsStore } from "@draftmesh/daemon/workspaces/facts-store";
import { startHostedTestHost, type HostedClient, type HostedTestHost } from "./hosted-helpers.js";

interface Envelope {
  code: string;
  message: string;
}

describe("workspace kind + links over HTTP (#257)", () => {
  let host: HostedTestHost;
  let call: HostedClient;
  /** Ids a test seeds facts for directly, held "owned" only while it does. */
  const seeding = new Set<string>();

  beforeEach(async () => {
    // The cloud's D4 ownership rule: the caller owns exactly the workspaces
    // this host holds; any other id is refused as `link_not_owner`, exactly
    // as the Postgres facts store refuses an absent or foreign id.
    host = await startHostedTestHost({
      workspaceFacts: createInMemoryWorkspaceFactsStore({
        ownerOf: (ws) => {
          if (seeding.has(ws)) return host.principal.principalId;
          try {
            host.docStore(ws);
            return host.principal.principalId;
          } catch {
            return null;
          }
        },
      }),
    });
    call = host.client;
  });

  afterEach(async () => {
    seeding.clear();
    await host.close();
  });

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  function ownerCtx(): DocAccessContext {
    return { principalId: host.principal.principalId, organizationId: host.principal.organizationId };
  }

  function createRaw(name: string, body?: Record<string, unknown>): Promise<Response> {
    return call("POST", "/v1/workspaces", { name, ...body });
  }

  async function register(name: string, body?: Record<string, unknown>): Promise<WorkspaceSummary> {
    const res = await createRaw(name, body);
    expect(res.status).toBe(200);
    return (await res.json()) as WorkspaceSummary;
  }

  function patch(ws: string, body: unknown): Promise<Response> {
    return call("PATCH", `/v1/workspaces/${ws}`, body);
  }

  /** A part-of link written straight to the facts store: no route writes one any more. */
  const link = (child: string, parent: string): Promise<void> =>
    host.workspaceFacts.link(child, parent, ownerCtx());

  async function list(): Promise<WorkspaceSummary[]> {
    const res = await call("GET", "/v1/workspaces");
    expect(res.status).toBe(200);
    return (await res.json()) as WorkspaceSummary[];
  }

  async function rowFor(ws: string): Promise<WorkspaceSummary> {
    const found = (await list()).find((row) => row.ws === ws);
    if (found === undefined) throw new Error(`workspace ${ws} is not listed`);
    return found;
  }

  const sortLinks = (links: WorkspaceLink[] | undefined): WorkspaceLink[] =>
    [...(links ?? [])].sort((a, b) => (a.ws < b.ws ? -1 : 1));

  // ---------------------------------------------------------------------------
  // Kind
  // ---------------------------------------------------------------------------

  describe("PATCH /v1/workspaces/{ws} — kind", () => {
    it("a freshly created workspace is untyped, and lists as kind: null", async () => {
      const created = await register("plain");
      expect(created.kind).toBeNull();
      expect((await rowFor(created.ws)).kind).toBeNull();
    });

    it("sets a kind, answers with the refreshed row, and stores it", async () => {
      const { ws } = await register("skills");

      const res = await patch(ws, { kind: "skill" });
      expect(res.status).toBe(200);
      expect(((await res.json()) as WorkspaceSummary).kind).toBe("skill");

      expect((await rowFor(ws)).kind).toBe("skill");
      expect((await host.workspaceFacts.get(ws)).kind).toBe("skill");
    });

    it("accepts every kind in the union", async () => {
      const { ws } = await register("many");
      for (const kind of ["project", "skill", "dashboard", "prototype"] as const) {
        expect((await patch(ws, { kind })).status).toBe(200);
        expect((await rowFor(ws)).kind).toBe(kind);
      }
    });

    it("null clears the kind back to 'never chosen'", async () => {
      const { ws } = await register("clearing");
      await patch(ws, { kind: "dashboard" });
      const res = await patch(ws, { kind: null });
      expect(res.status).toBe(200);
      expect(((await res.json()) as WorkspaceSummary).kind).toBeNull();
      // Cleared, not left as an empty string or the literal "null".
      expect((await host.workspaceFacts.get(ws)).kind).toBeNull();
    });

    it("an unrecognised kind is 400 kind_invalid — NOT the generic bad_request", async () => {
      const { ws } = await register("bogus");
      const res = await patch(ws, { kind: "wiki" });
      expect(res.status).toBe(400);
      expect(((await res.json()) as Envelope).code).toBe("kind_invalid");
      expect((await rowFor(ws)).kind).toBeNull();
    });

    it("a non-string kind is also kind_invalid", async () => {
      const { ws } = await register("nonstring");
      for (const kind of [7, true, [], { kind: "skill" }]) {
        const res = await patch(ws, { kind });
        expect(res.status).toBe(400);
        expect(((await res.json()) as Envelope).code).toBe("kind_invalid");
      }
    });

    it("an empty body is still a 400 — a client that asks for nothing learns so", async () => {
      const { ws } = await register("empty");
      expect((await patch(ws, {})).status).toBe(400);
    });

    it("an unknown key is still a 400", async () => {
      const { ws } = await register("unknownkey");
      expect((await patch(ws, { kind: "skill", nope: 1 })).status).toBe(400);
    });

    it("an unknown workspace is refused as 403 link_not_owner, as the cloud facts store refuses an absent id", async () => {
      const res = await patch("01NOTAWORKSPACE0000000000", { kind: "skill" });
      expect(res.status).toBe(403);
      expect(((await res.json()) as Envelope).code).toBe("link_not_owner");
    });

    it("CREATE can name the kind up front", async () => {
      const created = await register("typed-at-birth", { kind: "prototype" });
      expect(created.kind).toBe("prototype");
      expect((await host.workspaceFacts.get(created.ws)).kind).toBe("prototype");
    });

    it("CREATE with a bogus kind is 400 kind_invalid and creates nothing", async () => {
      const res = await createRaw("bad-at-birth", { kind: "wiki" });
      expect(res.status).toBe(400);
      expect(((await res.json()) as Envelope).code).toBe("kind_invalid");
      expect(await list()).toEqual([]);
    });
  });

  describe("PATCH /v1/workspaces/{ws} — the deleted local-assistant switches", () => {
    it("refuses a mixed patch with 501 before any mutation", async () => {
      const a = await register("save-cloud-refusal");
      // Phase 4: the local-assistant switches are unknown keys now; the sync toggle is still the 501.
      const response = await patch(a.ws, { syncEnabled: false, kind: "skill" });
      expect(response.status).toBe(501);
      expect(await response.json()).toMatchObject({ code: "feature_unavailable" });
      expect((await host.workspaceFacts.get(a.ws)).kind).toBeNull();
    });
  });

  describe("a link to a workspace the caller cannot see", () => {
    it("is omitted from the child's row rather than shown as an opaque id (D4)", async () => {
      const child = await register("child");
      seeding.add("01HIDDENPARENT000000000000");
      await host.workspaceFacts.link(child.ws, "01HIDDENPARENT000000000000", ownerCtx());
      seeding.clear();
      expect((await host.workspaceFacts.get(child.ws)).partOf).toEqual(["01HIDDENPARENT000000000000"]);
      expect((await rowFor(child.ws)).links).toEqual([]);
    });
  });

  // ---------------------------------------------------------------------------
  // GET /v1/workspaces
  // ---------------------------------------------------------------------------

  describe("GET /v1/workspaces", () => {
    it("every row carries kind and links, even when both are empty", async () => {
      await register("one");
      await register("two");
      const rows = await list();
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row.kind).toBeNull();
        // `[]` is a real "resolved, and there are none" — distinct from absent.
        expect(row.links).toEqual([]);
      }
    });

    it("shows a two-level chain one hop at a time", async () => {
      const grand = await register("grand", { kind: "project" });
      const mid = await register("mid", { kind: "project" });
      const leaf = await register("leaf", { kind: "dashboard" });
      await link(mid.ws, grand.ws);
      await link(leaf.ws, mid.ws);

      const midRow = await rowFor(mid.ws);
      expect(sortLinks(midRow.links)).toHaveLength(2);
      expect(midRow.links?.find((l) => l.direction === "parent")?.ws).toBe(grand.ws);
      expect(midRow.links?.find((l) => l.direction === "child")?.ws).toBe(leaf.ws);

      // ONE hop: the grandparent does not inline the leaf.
      const grandRow = await rowFor(grand.ws);
      expect(grandRow.links?.map((l) => l.ws)).toEqual([mid.ws]);
    });
  });

  // ---------------------------------------------------------------------------
  // The removed link routes: no entry owns them, so the listener answers its
  // final 404 — never a 501 — on every method, before parsing.
  // ---------------------------------------------------------------------------

  describe("the removed link, relate and link-request routes", () => {
    it("are unknown routes", async () => {
      const a = await register("a");
      const b = await register("b");
      for (const [method, path] of [
        ["PUT", `/v1/workspaces/${a.ws}/links/${b.ws}`],
        ["DELETE", `/v1/workspaces/${a.ws}/links/${b.ws}`],
        ["PUT", `/v1/workspaces/${a.ws}/related/${b.ws}`],
        ["DELETE", `/v1/workspaces/${a.ws}/related/${b.ws}`],
        ["POST", `/v1/workspaces/${a.ws}/link-requests`],
        ["PUT", `/v1/workspaces/${a.ws}/link-requests/01REQ`],
      ] as const) {
        const res = await call(method, path, method === "DELETE" ? undefined : {});
        expect(res.status, `${method} ${path}`).toBe(404);
      }
      expect((await host.workspaceFacts.get(a.ws)).partOf).toEqual([]);
    });

    it("never puts linkRequests on a row", async () => {
      const a = await register("a");
      expect(Object.hasOwn(await rowFor(a.ws), "linkRequests")).toBe(false);
    });
  });
});
