// specs/agent-inbox-on-mcp-design.md unit I2: `read_inbox` through the real
// MCP server — listing per posture, scopes, paging and cursors, since/asOf,
// the text and quote cuts, refused scopes, and whose inbox it is.

import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Annotation } from "@draftmesh/contracts";
import { serializeMarker } from "@draftmesh/contracts";
import type { DocStore, MarkersQueryParams, ReadResult } from "@draftmesh/engine/docs/doc-store";
import { createDraftmeshMcpServer } from "../src/server.js";
import type { McpServerOptions } from "../src/server.js";
import type { DocPrincipal, McpInboxScope, McpSurface } from "../src/surface.js";
import { createFakeSurface } from "./fake-surface.js";
import { readInboxPage, scopeHash } from "../src/inbox.js";
import { writeFileSync } from "node:fs";
import { hostedSurfaces, hostedSurfaceSnapshot } from "./helpers/hosted-surfaces.js";

const ME: DocPrincipal = { principalId: "p-agent", displayName: "Jig", email: null, principalKind: "user" };
const OTHER = { name: "Raj Mehta", principalId: "p-raj" };

const ago = (ms: number): string => new Date(Date.now() - ms).toISOString();

function marker(id: string, overrides: Partial<Annotation> = {}): Annotation {
  return {
    type: "comment",
    id,
    author: OTHER.name,
    principalId: OTHER.principalId,
    principalKind: "user",
    timestamp: ago(60_000),
    status: "open",
    replies: [],
    payload: { text: `body ${id}` },
    spliceByteOffset: 0,
    anchor: `quote ${id}`,
    ...overrides,
  } as Annotation;
}

const assignedToMe = (id: string, overrides: Partial<Annotation> = {}): Annotation =>
  marker(id, { assignedTo: { name: "Jig", principalId: "p-agent" }, ...overrides });

interface WorkspaceFixture {
  docs: Record<string, Annotation[]>;
  /** The resolve for this workspace is refused. */
  refused?: boolean;
  /** The current version's number; `commit` bumps it and keeps a snapshot. */
  n?: number;
  /** Runs inside the open-marker sweep, after it read: a commit racing the read. */
  duringSweep?: () => void;
  /** The next answered-question sweep fails (a partial read). */
  failAnsweredOnce?: boolean;
  /** The next open sweep skips this document (unreadable) and says so. */
  skipOnce?: string;
  /** The live read path rewrites approval payload versionIds (legacy → canonical), as the cloud host's D11 does. */
  liveRewrite?: Record<string, string>;
  /** Count of readVersion calls. */
  versionReads?: number;
  snapshots?: Map<string, Record<string, Annotation[]>>;
}

const versionOf = (ws: string, fixture: WorkspaceFixture): string => (fixture.n ?? 0) === 0 ? `v-${ws}` : `v-${ws}-${fixture.n}`;

/** Keep the current state as a version a later `readVersion` can serve, then start a new one. */
function snapshot(ws: string, fixture: WorkspaceFixture): void {
  fixture.snapshots ??= new Map();
  fixture.snapshots.set(versionOf(ws, fixture), structuredClone(fixture.docs));
}

/** Land a change: the old state stays readable at its version, the new state is a new version. */
function commit(ws: string, fixture: WorkspaceFixture, change: () => void): void {
  snapshot(ws, fixture);
  change();
  fixture.n = (fixture.n ?? 0) + 1;
  snapshot(ws, fixture);
}

interface Built {
  surface: McpSurface;
  resolves: Array<{ ws: string; docPath?: string; docOp?: string }>;
  sweeps: Array<{ ws: string; query: MarkersQueryParams }>;
}

/** A surface whose stores answer queryMarkers / read from `workspaces`. */
function inboxSurface(
  workspaces: Record<string, WorkspaceFixture>,
  scopes: McpInboxScope[] = Object.keys(workspaces).map((workspaceId) => ({ workspaceId })),
  extra: Partial<McpSurface> & { aliases?: string[] } = {}
): Built {
  const resolves: Built["resolves"] = [];
  const sweeps: Built["sweeps"] = [];
  const { aliases, ...overrides } = extra;
  const base = createFakeSurface({ inbox: { scopes, ...(aliases !== undefined ? { aliases } : {}) } });
  for (const [ws, fixture] of Object.entries(workspaces)) snapshot(ws, fixture);
  const storeFor = (ws: string, fixture: WorkspaceFixture): DocStore => {
    const all = (): Array<{ docPath: string; marker: Annotation }> =>
      Object.entries(fixture.docs).flatMap(([docPath, markers]) => markers.map((m) => ({ docPath, marker: m })));
    return {
      queryMarkers: async (query: MarkersQueryParams, _principal: DocPrincipal, opts?: { withVersionId?: true }) => {
        sweeps.push({ ws, query });
        if (query.status === "resolved" && fixture.failAnsweredOnce === true) {
          fixture.failAnsweredOnce = false;
          return { ok: false, error: { code: "server_error" } };
        }
        const skip = query.status === "open" ? fixture.skipOnce : undefined;
        if (skip !== undefined) fixture.skipOnce = undefined;
        const items = structuredClone(all()).filter(
          ({ docPath, marker: m }) =>
            docPath !== skip && (query.status === undefined || m.status === query.status) && (query.type === undefined || m.type === query.type)
        );
        for (const { marker: m } of items) {
          const payload = m.payload as { versionId?: string };
          const canonical = payload.versionId !== undefined ? fixture.liveRewrite?.[payload.versionId] : undefined;
          if (canonical !== undefined) payload.versionId = canonical;
        }
        const readAt = versionOf(ws, fixture);
        if (query.status === "open" && fixture.duringSweep !== undefined) {
          const race = fixture.duringSweep;
          fixture.duringSweep = undefined;
          race();
        }
        return {
          ok: true,
          value: { items, ...(opts?.withVersionId === true ? { versionId: readAt } : {}), ...(skip !== undefined ? { skippedDocs: 1 } : {}) },
        };
      },
      readVersion: async (path: string, versionId: string) => {
        fixture.versionReads = (fixture.versionReads ?? 0) + 1;
        const markers = fixture.snapshots?.get(versionId)?.[path];
        if (markers === undefined) return { ok: false, error: { code: "not_found" } };
        const content = markers.map((m) => { const out = serializeMarker(m); if (!out.ok) throw new Error(out.error); return out.marker; }).join("\n");
        return { ok: true, value: { encoding: "text", content } };
      },
      read: async (path: string) => {
        const markers = fixture.docs[path];
        if (markers === undefined) return { ok: false, error: { code: "not_found" } };
        return {
          ok: true,
          value: { encoding: "text", path, content: "x", markers, degradedCount: 0, duplicateIdCount: 0, versionId: versionOf(ws, fixture), contentHash: "h" } as ReadResult,
        };
      },
    } as unknown as DocStore;
  };
  const surface: McpSurface = Object.assign(base, {
    principal: () => ME,
    resolveDocStore: async (ws: string, ctx: { docPath?: string; docOp?: string }) => {
      resolves.push({ ws, ...(ctx.docPath !== undefined ? { docPath: ctx.docPath } : {}), ...(ctx.docOp !== undefined ? { docOp: ctx.docOp } : {}) });
      const fixture = workspaces[ws];
      if (fixture === undefined || fixture.refused === true) return { ok: false as const, error: { code: "forbidden" as const } };
      return { ok: true as const, value: storeFor(ws, fixture) };
    },
    ...overrides,
  });
  return { surface, resolves, sweeps };
}

async function connect(surface: McpSurface, opts: McpServerOptions = {}) {
  const server = createDraftmeshMcpServer(surface, { name: "inbox", version: "1" }, opts);
  const client = new Client({ name: "inbox", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  return {
    client,
    call: async (args: Record<string, unknown> = {}) => (await client.callTool({ name: "read_inbox", arguments: args })) as CallToolResult,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

interface Page {
  items: Array<Record<string, unknown> & { markerId: string; reason: string; ws: string; text: string; at: string }>;
  nextCursor: string | null;
  asOf: string;
}

function page(result: CallToolResult): Page {
  expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
  const block = result.content[0] as { type: "text"; text: string };
  return JSON.parse(block.text) as Page;
}

function errorCode(result: CallToolResult): string {
  expect(result.isError).toBe(true);
  return (JSON.parse((result.content[0] as { text: string }).text) as { code: string }).code;
}

async function drain(call: (args: Record<string, unknown>) => Promise<CallToolResult>, args: Record<string, unknown> = {}) {
  const pages: Page[] = [];
  let cursor: string | null | undefined;
  do {
    const p = page(await call({ ...args, ...(cursor !== undefined && cursor !== null ? { cursor } : {}) }));
    pages.push(p);
    cursor = p.nextCursor;
  } while (cursor !== null && pages.length < 50);
  return pages;
}

describe("read_inbox listing", () => {
  it("is listed on the standing agent and the OAuth connector, never the task callback", async () => {
    const surfaces = hostedSurfaces();
    for (const name of ["standing agent", "standing agent, document grants", "OAuth connector"]) {
      const snap = await hostedSurfaceSnapshot(surfaces[name]!);
      expect(snap.tools.map((t) => t.name), name).toContain("read_inbox");
      expect(snap.instructions, name).toContain("read_inbox lists threads waiting on you");
    }
    const task = await hostedSurfaceSnapshot(surfaces["task callback"]!);
    expect(task.tools.map((t) => t.name)).not.toContain("read_inbox");
    expect(task.instructions).not.toContain("read_inbox");
  });

  it("refuses a hand-written tools/call on a door without the seam", async () => {
    const { call, close } = await connect(hostedSurfaces()["task callback"]!);
    try {
      const result = await call({});
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("read_inbox");
    } finally {
      await close();
    }
  });

  it("is listed under a closed tool policy only where the policy allows it", async () => {
    const denied = Object.assign(createFakeSurface(), { allowedTools: new Set(["read_doc"]) });
    expect((await hostedSurfaceSnapshot(denied)).tools.map((t) => t.name)).not.toContain("read_inbox");
  });
});

describe("read_inbox rows", () => {
  it("returns only what is addressed to the caller, with the row shape the spec names", async () => {
    const long = "x".repeat(700);
    const { surface } = inboxSurface({
      W1: {
        docs: {
          "specs/pricing.md": [
            assignedToMe("q-mine", { type: "question", payload: { prompt: "Which plan?" }, anchor: "Audit export is included on" }),
            marker("q-other", { type: "question", assignedTo: { name: "Raj", principalId: "p-someone" } }),
            marker("c-mention", { mentions: [{ name: "Ada", principalId: "p-ada" }] }),
            assignedToMe("c-long", { payload: { text: long }, anchor: "a".repeat(400), timestamp: ago(120_000) }),
          ],
        },
      },
    });
    const { call, close } = await connect(surface, { uiBaseUrl: () => "https://app.example.com/" });
    try {
      const p = page(await call({}));
      expect(p.items.map((i) => i.markerId)).toEqual(["q-mine", "c-long"]);
      expect(p.items[0]).toMatchObject({
        ws: "W1",
        path: "specs/pricing.md",
        markerId: "q-mine",
        type: "question",
        reason: "assigned",
        from: { name: "Raj Mehta", principalKind: "user" },
        text: "Which plan?",
        quote: "Audit export is included on",
        versionId: "v-W1",
      });
      expect(String(p.items[0]!.uiUrl)).toContain("openWs=W1");
      expect(p.items[1]!.text).toHaveLength(500);
      expect(String(p.items[1]!.quote)).toHaveLength(160);
      expect(p.nextCursor).toBeNull();
      // asOf is an opaque token (a version watermark), not a clock reading.
      expect(typeof p.asOf).toBe("string");
    } finally {
      await close();
    }
  });

  it("each reason kind, through the tool", async () => {
    const { surface } = inboxSurface({
      W1: {
        docs: {
          "a.md": [
            assignedToMe("assigned", { timestamp: ago(10_000) }),
            marker("mentioned", { timestamp: ago(20_000), mentions: [{ name: "Jig", principalId: "p-agent" }] }),
            marker("replied", {
              author: "Jig",
              principalId: "p-agent",
              timestamp: ago(90_000),
              replies: [{ author: "Raj Mehta", principalId: "p-raj", timestamp: ago(30_000), text: "re" }],
            }),
            marker("answered", {
              type: "question",
              status: "resolved",
              author: "Jig",
              principalId: "p-agent",
              timestamp: ago(90_000),
              replies: [{ author: "Priya", principalId: "p-priya", timestamp: ago(40_000), text: "Pro" }],
            }),
          ],
        },
      },
    });
    const { call, close } = await connect(surface);
    try {
      const p = page(await call({}));
      expect(p.items.map((i) => [i.markerId, i.reason])).toEqual([
        ["assigned", "assigned"],
        ["mentioned", "mentioned"],
        ["replied", "replied"],
        ["answered", "answered"],
      ]);
      expect(p.items.find((i) => i.markerId === "answered")!.text).toBe("Pro");
    } finally {
      await close();
    }
  });

  it("treats the door's AUTHENTICATED write stamp as mine, never a declared name's", async () => {
    // The agent replied under its write stamp; the thread mentions it by its principal.
    const thread = marker("t", {
      mentions: [{ name: "Jig", principalId: "p-agent" }],
      replies: [{ author: "Jig", principalId: "stamp-1", timestamp: ago(1000), text: "on it" }],
    });
    const vouched = await connect(inboxSurface({ W1: { docs: { "a.md": [thread] } } }).surface, {
      agentIdentity: { name: "Jig", principalId: "stamp-1" },
    });
    try {
      expect(page(await vouched.call({})).items).toEqual([]);
    } finally {
      await vouched.close();
    }
    // A declared agent name stamps `agent-<slug>`, which names nobody in
    // particular: it is never an alias, so a stranger's reply under the same
    // declared name cannot clear (or claim) a row.
    const declared = marker("d", {
      mentions: [{ name: "Jig", principalId: "p-agent" }],
      replies: [{ author: "Jig", principalId: "agent-jig", timestamp: ago(1000), text: "not me" }],
    });
    const unvouched = await connect(inboxSurface({ W1: { docs: { "a.md": [declared] } } }).surface, { declaredAgentName: "Jig" });
    try {
      expect(page(await unvouched.call({})).items.map((i) => i.markerId)).toEqual(["d"]);
    } finally {
      await unvouched.close();
    }
  });

  it("host aliases widen 'me': an item addressed to my other id is mine, another principal's never is", async () => {
    const { surface } = inboxSurface(
      {
        W1: {
          docs: {
            "a.md": [
              marker("by-row-id", { assignedTo: { name: "Jig", principalId: "agt-registry" } }),
              marker("someone-else", { assignedTo: { name: "Jig", principalId: "p-impostor" } }),
            ],
          },
        },
      },
      undefined,
      { aliases: ["agt-registry"] }
    );
    const { call, close } = await connect(surface);
    try {
      expect(page(await call({})).items.map((i) => i.markerId)).toEqual(["by-row-id"]);
    } finally {
      await close();
    }
  });
});

describe("read_inbox scopes", () => {
  it("reads a document scope at the read rung and never sweeps its workspace", async () => {
    const built = inboxSurface({ W1: { docs: { "granted.md": [assignedToMe("g")], "other.md": [assignedToMe("o")] } } }, [
      { workspaceId: "W1", docPath: "granted.md" },
    ]);
    const { call, close } = await connect(built.surface);
    try {
      const p = page(await call({}));
      expect(p.items.map((i) => [i.markerId, i.versionId])).toEqual([["g", "v-W1"]]);
      expect(built.resolves).toEqual([{ ws: "W1", docPath: "granted.md", docOp: "read" }]);
      expect(built.sweeps).toEqual([]);
    } finally {
      await close();
    }
  });

  it("a refused scope contributes nothing and does not fail the read", async () => {
    const { surface } = inboxSurface({ W1: { docs: { "a.md": [assignedToMe("a")] }, refused: true }, W2: { docs: { "b.md": [assignedToMe("b")] } } });
    const { call, close } = await connect(surface);
    try {
      expect(page(await call({})).items.map((i) => i.ws)).toEqual(["W2"]);
    } finally {
      await close();
    }
  });

  it("never runs the workspace resolve where the door says it serves no map there", async () => {
    const built = inboxSurface({ W1: { docs: { "a.md": [assignedToMe("a")] } } }, [{ workspaceId: "W1" }], {
      servesWorkspaceMap: () => false,
    });
    const { call, close } = await connect(built.surface);
    try {
      expect(page(await call({})).items).toEqual([]);
      expect(built.resolves).toEqual([]);
    } finally {
      await close();
    }
  });

  it("workspaceId narrows to one workspace; an unknown one is an empty page, not an oracle", async () => {
    const { surface } = inboxSurface({ W1: { docs: { "a.md": [assignedToMe("a")] } }, W2: { docs: { "b.md": [assignedToMe("b")] } } });
    const { call, close } = await connect(surface);
    try {
      expect(page(await call({ workspaceId: "W2" })).items.map((i) => i.ws)).toEqual(["W2"]);
      expect(page(await call({ workspaceId: "nope" }))).toMatchObject({ items: [], nextCursor: null });
    } finally {
      await close();
    }
  });

  it("an error stating the scopes is the tool's error", async () => {
    const surface = createFakeSurface({ inbox: { error: { ok: false, error: { code: "server_error" } } } });
    const { call, close } = await connect(surface);
    try {
      expect(errorCode(await call({}))).toBe("server_error");
    } finally {
      await close();
    }
  });
});

describe("read_inbox paging", () => {
  it("pages across scopes with every row exactly once, then a null cursor", async () => {
    const workspaces: Record<string, WorkspaceFixture> = {};
    for (const ws of ["W1", "W2", "W3"]) {
      workspaces[ws] = { docs: { "a.md": [assignedToMe(`${ws}-1`, { timestamp: ago(1000) }), assignedToMe(`${ws}-2`, { timestamp: ago(2000) }), assignedToMe(`${ws}-3`, { timestamp: ago(2000) })] } };
    }
    const { surface } = inboxSurface(workspaces);
    const { call, close } = await connect(surface);
    try {
      const pages = await drain(call, { limit: 2 });
      const ids = pages.flatMap((p) => p.items.map((i) => i.markerId));
      // Scopes are visited in a fixed order (by scope hash); within one, newest first.
      expect([...ids].sort()).toEqual(["W1-1", "W1-2", "W1-3", "W2-1", "W2-2", "W2-3", "W3-1", "W3-2", "W3-3"]);
      expect(new Set(ids).size).toBe(9);
      for (const ws of ["W1", "W2", "W3"]) {
        expect(ids.filter((id) => id.startsWith(ws))).toEqual([`${ws}-1`, `${ws}-2`, `${ws}-3`]);
      }
      expect(pages.at(-1)!.nextCursor).toBeNull();
      // The traversal's last asOf, passed back, finds nothing that has not changed.
      expect(page(await call({ since: pages.at(-1)!.asOf })).items).toEqual([]);
    } finally {
      await close();
    }
  });

  it("returns an empty page with a cursor when the sweep bound stops before any row (12 workspaces)", async () => {
    const workspaces: Record<string, WorkspaceFixture> = {};
    for (let i = 1; i <= 12; i += 1) workspaces[`W${String(i).padStart(2, "0")}`] = { docs: { "a.md": [] } };
    const built = inboxSurface(workspaces);
    const { call, close } = await connect(built.surface);
    try {
      const first = page(await call({}));
      expect(first.items).toEqual([]);
      expect(first.nextCursor).not.toBeNull();
      expect(new Set(built.sweeps.map((s) => s.ws)).size).toBe(10);
      const second = page(await call({ cursor: first.nextCursor }));
      expect(second.items).toEqual([]);
      expect(second.nextCursor).toBeNull();
      expect(new Set(built.sweeps.map((s) => s.ws)).size).toBe(12);
    } finally {
      await close();
    }
  });

  it("refuses a cursor reused with another since or workspaceId, and an unknown cursor", async () => {
    const { surface } = inboxSurface({ W1: { docs: { "a.md": [assignedToMe("a", { timestamp: ago(1000) }), assignedToMe("b", { timestamp: ago(2000) })] } } });
    const { call, close } = await connect(surface);
    try {
      const first = page(await call({ limit: 1 }));
      expect(first.nextCursor).not.toBeNull();
      expect(errorCode(await call({ limit: 1, cursor: first.nextCursor, since: "2026-01-01T00:00:00Z" }))).toBe("bad_request");
      expect(errorCode(await call({ limit: 1, cursor: first.nextCursor, workspaceId: "W1" }))).toBe("bad_request");
      expect(errorCode(await call({ cursor: "not-a-cursor" }))).toBe("bad_request");
      expect(errorCode(await call({ since: "yesterday-ish" }))).toBe("bad_request");
      expect(page(await call({ limit: 1, cursor: first.nextCursor })).items.map((i) => i.markerId)).toEqual(["b"]);
    } finally {
      await close();
    }
  });
});

const encodeToken = (value: unknown): string => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
const hashOf = (workspaceId: string, docPath?: string): string => scopeHash({ workspaceId, ...(docPath !== undefined ? { docPath } : {}) });

describe("read_inbox since and asOf (the version watermark)", () => {
  it("two polls straddling a new reply return it; a third poll returns nothing", async () => {
    const thread = marker("t", { author: "Jig", principalId: "p-agent", timestamp: ago(60_000) });
    const w1: WorkspaceFixture = { docs: { "a.md": [thread] } };
    const { surface } = inboxSurface({ W1: w1 });
    const { call, close } = await connect(surface);
    try {
      const first = page(await call({}));
      expect(first.items).toEqual([]);
      expect(page(await call({ since: first.asOf })).items).toEqual([]);
      commit("W1", w1, () => {
        thread.replies.push({ author: "Raj Mehta", principalId: "p-raj", timestamp: ago(30_000), text: "done" });
      });
      const second = page(await call({ since: first.asOf }));
      expect(second.items.map((i) => [i.markerId, i.reason, i.text])).toEqual([["t", "replied", "done"]]);
      expect(page(await call({ since: second.asOf })).items).toEqual([]);
    } finally {
      await close();
    }
  });

  it("a reassign and a reopen are delivered under since, though no record's stamp moved", async () => {
    const old = marker("q-old", { timestamp: ago(3_600_000) });
    const closed = assignedToMe("q-closed", { timestamp: ago(3_600_000), status: "resolved" });
    const still = assignedToMe("q-still", { timestamp: ago(3_600_000) });
    const w1: WorkspaceFixture = { docs: { "a.md": [old, closed, still] } };
    const { surface } = inboxSurface({ W1: w1 });
    const { call, close } = await connect(surface);
    try {
      const first = page(await call({}));
      expect(first.items.map((i) => i.markerId)).toEqual(["q-still"]);
      commit("W1", w1, () => {
        old.assignedTo = { name: "Jig", principalId: "p-agent" };
        closed.status = "open";
      });
      const delta = page(await call({ since: first.asOf }));
      expect(delta.items.map((i) => [i.markerId, i.reason]).sort()).toEqual([["q-closed", "assigned"], ["q-old", "assigned"]]);
    } finally {
      await close();
    }
  });

  it("a commit that lands after the sweep read, stamped before the call, is delivered on the next poll", async () => {
    const thread = marker("t", { author: "Jig", principalId: "p-agent", timestamp: ago(60_000), replies: [{ author: "Raj Mehta", principalId: "p-raj", timestamp: ago(50_000), text: "first" }] });
    const w1: WorkspaceFixture = { docs: { "a.md": [thread] } };
    const { surface } = inboxSurface({ W1: w1 });
    const { call, close } = await connect(surface);
    try {
      // The reply is stamped BEFORE this poll began but commits after its read.
      w1.duringSweep = () =>
        commit("W1", w1, () => {
          thread.replies.push({ author: "Ada", principalId: "p-ada", timestamp: ago(40_000), text: "raced" });
        });
      const first = page(await call({}));
      expect(first.items.map((i) => i.text)).toEqual(["first"]);
      expect(page(await call({ since: first.asOf })).items.map((i) => i.text)).toEqual(["raced"]);
    } finally {
      await close();
    }
  });

  it("a future-dated stamp is delivered, with and without since", async () => {
    const w1: WorkspaceFixture = { docs: { "a.md": [] } };
    const { surface } = inboxSurface({ W1: w1 });
    const { call, close } = await connect(surface);
    try {
      const first = page(await call({}));
      commit("W1", w1, () => {
        w1.docs["a.md"]!.push(assignedToMe("future", { timestamp: new Date(Date.now() + 86_400_000).toISOString() }));
      });
      expect(page(await call({ since: first.asOf })).items.map((i) => i.markerId)).toEqual(["future"]);
      expect(page(await call({})).items.map((i) => i.markerId)).toEqual(["future"]);
    } finally {
      await close();
    }
  });

  it("an asOf from a page that ended inside a scope never skips that scope's tail", async () => {
    const w1: WorkspaceFixture = { docs: { "a.md": [assignedToMe("a", { timestamp: ago(1000) }), assignedToMe("b", { timestamp: ago(2000) })] } };
    const { surface } = inboxSurface({ W1: w1 });
    const { call, close } = await connect(surface);
    try {
      const first = page(await call({ limit: 1 }));
      expect(first.items.map((i) => i.markerId)).toEqual(["a"]);
      expect(first.nextCursor).not.toBeNull();
      // The caller stops paging and polls from this page's asOf: "b" is still delivered.
      expect(page(await call({ since: first.asOf })).items.map((i) => i.markerId)).toContain("b");
    } finally {
      await close();
    }
  });

  it("a watermark the store cannot serve delivers again rather than dropping (at least once)", async () => {
    const { surface } = inboxSurface({ W1: { docs: { "a.md": [assignedToMe("a")] } } });
    const { call, close } = await connect(surface);
    try {
      const unknown = `i1..v-nowhere:${hashOf("W1")}`;
      expect(page(await call({ since: unknown })).items.map((i) => i.markerId)).toEqual(["a"]);
    } finally {
      await close();
    }
  });

  it("a scope newly in reach delivers everything waiting there, even unchanged since the watermark", async () => {
    const w1: WorkspaceFixture = { docs: { "a.md": [assignedToMe("a")], "b.md": [assignedToMe("b")] } };
    const narrow = inboxSurface({ W1: w1 }, [{ workspaceId: "W1", docPath: "a.md" }]);
    const one = await connect(narrow.surface);
    let asOf: string;
    try {
      asOf = page(await one.call({})).asOf;
    } finally {
      await one.close();
    }
    const wide = inboxSurface({ W1: w1 }, [{ workspaceId: "W1", docPath: "a.md" }, { workspaceId: "W1", docPath: "b.md" }]);
    const two = await connect(wide.surface);
    try {
      expect(page(await two.call({ since: asOf })).items.map((i) => i.markerId)).toEqual(["b"]);
    } finally {
      await two.close();
    }
  });

  it("tags rows from a shared-in workspace with its ownerTenantId", async () => {
    const { surface } = inboxSurface({ W1: { docs: { "a.md": [assignedToMe("a")] } } }, [{ workspaceId: "W1", ownerTenantId: "T-OTHER" }]);
    const { call, close } = await connect(surface);
    try {
      expect(page(await call({})).items[0]).toMatchObject({ markerId: "a", ownerTenantId: "T-OTHER" });
    } finally {
      await close();
    }
  });

  it("validates every token and cursor field, answering bad_request, never a server error", async () => {
    const { surface } = inboxSurface({ W1: { docs: { "a.md": [assignedToMe("a", { timestamp: ago(1000) }), assignedToMe("b", { timestamp: ago(2000) })] } } });
    const { call, close } = await connect(surface);
    try {
      const head = { v: 3, s: hashOf("W1"), k: null, q: "", w: null, p: null, o: null };
      const cursorOf = (h: unknown, marks = ""): string => `${encodeToken(h)}~${marks}`;
      const bad: string[] = [
        cursorOf({ ...head, k: [1e300, "", ""] }),
        cursorOf({ ...head, k: [Number.MAX_VALUE, "a", "b"] }),
        cursorOf({ ...head, k: ["x", "a", "b"] }),
        cursorOf({ ...head, s: "short" }),
        cursorOf({ ...head, o: "W1\u0000" }),
        cursorOf({ ...head, p: "not a version!" }),
        cursorOf({ ...head, extra: true }),
        cursorOf({ ...head, v: 2 }),
        cursorOf(head, "v1:tooshort"),
        cursorOf(head, `bad version!:${hashOf("W1")}`),
        encodeToken(head),
        "x".repeat(10_000),
      ];
      for (const crafted of bad) {
        expect(errorCode(await call({ cursor: crafted })), crafted.slice(0, 80)).toBe("bad_request");
      }
      expect(page(await call({ cursor: cursorOf(head) })).items.map((i) => i.markerId)).toEqual(["a", "b"]);
      for (const since of ["2026-11-21T00:00:00Z", `i1..!:${hashOf("W1")}`, "i2..", `i1.short.`, `i1..v1:${hashOf("W1")}+bad`]) {
        expect(errorCode(await call({ since })), since).toBe("bad_request");
      }
    } finally {
      await close();
    }
  });
});

describe("read_inbox round 3: watermark completeness, rotation, bounds, token size", () => {
  it("polls, changes and polls again with a watermark already recorded", async () => {
    const thread = marker("t", { author: "Jig", principalId: "p-agent", timestamp: ago(60_000) });
    const keep = assignedToMe("keep", { timestamp: ago(120_000) });
    const w1: WorkspaceFixture = { docs: { "a.md": [keep], "b.md": [thread] } };
    const { surface } = inboxSurface({ W1: w1 });
    const { call, close } = await connect(surface);
    try {
      const first = page(await call({}));
      expect(first.items.map((i) => i.markerId)).toEqual(["keep"]);
      expect(first.asOf).toContain(hashOf("W1"));
      expect(page(await call({ since: first.asOf })).items).toEqual([]);
      commit("W1", w1, () => {
        thread.replies.push({ author: "Raj Mehta", principalId: "p-raj", timestamp: ago(30_000), text: "done" });
      });
      const second = page(await call({ since: first.asOf }));
      expect(second.items.map((i) => [i.markerId, i.text])).toEqual([["t", "done"]]);
      expect(page(await call({ since: second.asOf })).items).toEqual([]);
    } finally {
      await close();
    }
  });

  it("a failed answered sweep does not advance the watermark: the answer arrives on the next poll", async () => {
    const question = marker("q", { type: "question", author: "Jig", principalId: "p-agent", status: "open", payload: { prompt: "Which?" } });
    const w1: WorkspaceFixture = { docs: { "a.md": [assignedToMe("keep"), question] } };
    const { surface } = inboxSurface({ W1: w1 });
    const { call, close } = await connect(surface);
    try {
      const first = page(await call({}));
      commit("W1", w1, () => {
        question.status = "resolved";
        question.replies.push({ author: "Priya", principalId: "p-priya", timestamp: ago(1000), text: "Pro" });
      });
      w1.failAnsweredOnce = true;
      const partial = page(await call({ since: first.asOf }));
      expect(partial.items).toEqual([]);
      expect(page(await call({ since: partial.asOf })).items.map((i) => [i.markerId, i.reason])).toEqual([["q", "answered"]]);
    } finally {
      await close();
    }
  });

  it("a sweep that skipped a document does not advance the watermark", async () => {
    const w1: WorkspaceFixture = { docs: { "a.md": [assignedToMe("keep")], "b.md": [] } };
    const { surface } = inboxSurface({ W1: w1 });
    const { call, close } = await connect(surface);
    try {
      const first = page(await call({}));
      commit("W1", w1, () => {
        w1.docs["b.md"]!.push(assignedToMe("new"));
      });
      w1.skipOnce = "b.md";
      const partial = page(await call({ since: first.asOf }));
      expect(partial.items).toEqual([]);
      expect(page(await call({ since: partial.asOf })).items.map((i) => i.markerId)).toEqual(["new"]);
    } finally {
      await close();
    }
  });

  it("a host-rewritten approval versionId does not re-deliver a sign-off request on every poll", async () => {
    const legacy = "a".repeat(40);
    const request = assignedToMe("r", { type: "approval_request", payload: { contentHash: "h", versionId: legacy, note: "Please" } });
    const w1: WorkspaceFixture = { docs: { "a.md": [request] }, liveRewrite: { [legacy]: "01CANONICALCOMMITID0000000" } };
    const { surface } = inboxSurface({ W1: w1 });
    const { call, close } = await connect(surface);
    try {
      const first = page(await call({}));
      expect(first.items.map((i) => i.markerId)).toEqual(["r"]);
      expect(page(await call({ since: first.asOf })).items).toEqual([]);
    } finally {
      await close();
    }
  });

  it("rotation: 30 workspaces polled with since and never following nextCursor still reach every workspace", async () => {
    const workspaces: Record<string, WorkspaceFixture> = {};
    for (let i = 1; i <= 30; i += 1) workspaces[`W${String(i).padStart(2, "0")}`] = { docs: { "a.md": [] } };
    const { surface } = inboxSurface(workspaces);
    const { call, close } = await connect(surface);
    try {
      let asOf = page(await call({})).asOf;
      for (const [ws, fixture] of Object.entries(workspaces)) {
        commit(ws, fixture, () => {
          fixture.docs["a.md"]!.push(assignedToMe(`m-${ws}`));
        });
      }
      const seen = new Set<string>();
      for (let poll = 0; poll < 3; poll += 1) {
        const p = page(await call({ since: asOf }));
        for (const item of p.items) seen.add(item.markerId);
        asOf = p.asOf;
      }
      expect(seen.size).toBe(30);
    } finally {
      await close();
    }
  });

  it("bounds the FIRST scope's version reads and time too, and every page makes progress", async () => {
    const docs: Record<string, Annotation[]> = {};
    for (let i = 0; i < 120; i += 1) docs[`d${String(i).padStart(3, "0")}.md`] = [assignedToMe(`m${i}`, { timestamp: ago(1000 + i) })];
    const w1: WorkspaceFixture = { docs };
    const built = inboxSurface({ W1: w1 });
    const { call, close } = await connect(built.surface);
    try {
      const full = await drain(call, { limit: 50 });
      const asOf = full.at(-1)!.asOf;
      w1.versionReads = 0;
      // Nothing changed: every row needs one version read to prove it, 50 per call.
      const pages = await drain(call, { since: asOf });
      expect(pages.flatMap((p) => p.items)).toEqual([]);
      expect(pages.length).toBe(3);
      expect(w1.versionReads).toBe(120);
    } finally {
      await close();
    }
  });

  it("the time budget ends a page inside the first scope, after at least one row", async () => {
    const workspaceDocs: Record<string, Annotation[]> = { "a.md": [assignedToMe("x", { timestamp: ago(1000) }), assignedToMe("y", { timestamp: ago(2000) }), assignedToMe("z", { timestamp: ago(3000) })] };
    const built = inboxSurface({ W1: { docs: workspaceDocs } });
    let clock = 0;
    const deps = {
      scopes: built.surface.inboxScopes!.bind(built.surface),
      resolveWorkspace: (ws: string) => built.surface.resolveDocStore(ws, {}),
      resolveDocument: (ws: string, docPath: string) => built.surface.resolveDocStore(ws, { docPath, docOp: "read" }),
      principal: ME,
      writeStampIds: [],
      uiUrl: () => undefined,
      defaultLimit: 20,
      now: () => (clock += 1_000),
      budget: { ms: 2_500 },
    };
    const first = await readInboxPage({}, deps);
    if (!first.ok) throw new Error("refused");
    expect(first.value.items.length).toBeGreaterThanOrEqual(1);
    expect(first.value.items.length).toBeLessThan(3);
    expect(first.value.nextCursor).not.toBeNull();
    const all = [...first.value.items];
    let cursor = first.value.nextCursor;
    while (cursor !== null) {
      const more = await readInboxPage({ cursor }, deps);
      if (!more.ok) throw new Error("refused");
      all.push(...more.value.items);
      cursor = more.value.nextCursor;
    }
    expect(all.map((i) => i.markerId)).toEqual(["x", "y", "z"]);
  });

  it("token size: 30 and 500 workspace scopes; a server-issued token is always accepted (1,000 long-path scopes)", async () => {
    const sizes: Record<number, number> = {};
    for (const count of [30, 500]) {
      const workspaces: Record<string, WorkspaceFixture> = {};
      for (let i = 0; i < count; i += 1) workspaces[`01WORKSPACE${String(i).padStart(15, "0")}`] = { docs: { "a.md": [assignedToMe(`m${i}`)] }, n: 7 };
      const built = inboxSurface(workspaces);
      const deps = {
        scopes: built.surface.inboxScopes!.bind(built.surface),
        resolveWorkspace: (ws: string) => built.surface.resolveDocStore(ws, {}),
        resolveDocument: (ws: string, docPath: string) => built.surface.resolveDocStore(ws, { docPath, docOp: "read" }),
        principal: ME,
        writeStampIds: [],
        uiUrl: () => undefined,
        defaultLimit: 50,
        budget: { workspaces: 10_000 },
      };
      const result = await readInboxPage({ limit: 50 }, deps);
      if (!result.ok) throw new Error("refused");
      let asOf = result.value.asOf;
      let cursor = result.value.nextCursor;
      while (cursor !== null) {
        const more = await readInboxPage({ limit: 50, cursor }, deps);
        if (!more.ok) throw new Error("refused");
        asOf = more.value.asOf;
        cursor = more.value.nextCursor;
      }
      sizes[count] = asOf.length;
      const again = await readInboxPage({ since: asOf }, deps);
      expect(again.ok).toBe(true);
    }
    // About 40 characters a workspace scope (a 26-character version, a 12-character hash).
    expect(sizes[30]).toBeLessThan(30 * 45);
    expect(sizes[500]).toBeLessThan(500 * 45);
    // 1,000 document scopes with 1,000-character paths, each a distinct version.
    const docs: Record<string, Annotation[]> = {};
    const scopes: McpInboxScope[] = [];
    for (let i = 0; i < 1_000; i += 1) {
      const path = `${"p".repeat(990)}${String(i).padStart(6, "0")}.md`;
      docs[path] = [assignedToMe(`d${i}`)];
      scopes.push({ workspaceId: "W1", docPath: path });
    }
    const built = inboxSurface({ W1: { docs } }, scopes);
    const deps = {
      scopes: built.surface.inboxScopes!.bind(built.surface),
      resolveWorkspace: (ws: string) => built.surface.resolveDocStore(ws, {}),
      resolveDocument: (ws: string, docPath: string) => built.surface.resolveDocStore(ws, { docPath, docOp: "read" }),
      principal: ME,
      writeStampIds: [],
      uiUrl: () => undefined,
      defaultLimit: 50,
      budget: { docReads: 10_000 },
    };
    let result = await readInboxPage({ limit: 50 }, deps);
    let asOf = "";
    for (;;) {
      if (!result.ok) throw new Error(`refused: ${JSON.stringify(result.error)}`);
      asOf = result.value.asOf;
      if (result.value.nextCursor === null) break;
      result = await readInboxPage({ limit: 50, cursor: result.value.nextCursor }, deps);
    }
    expect((await readInboxPage({ since: asOf }, deps)).ok).toBe(true);
    const report = process.env["INBOX_TOKEN_SIZE_OUT"];
    if (report !== undefined) {
      writeFileSync(report, `30 scopes ${sizes[30]} chars, 500 scopes ${sizes[500]} chars, 1,000 doc scopes ${asOf.length} chars\n`);
    }
  });
});

