import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { compactAdvertisedSchema } from "../src/advertised-schema.js";
import { createToolDefinitions } from "../src/registry.js";
import { createDraftmeshMcpServer } from "../src/server.js";
import type { McpSurface } from "../src/surface.js";
import { createFakeSurface, WS_ID } from "./fake-surface.js";
import { hostedSurfaces, oauthConnectorSurface } from "./helpers/hosted-surfaces.js";

const CONTROL = "^[^\\x00-\\x1f\\x7f]*$";

describe("compactAdvertisedSchema", () => {
  it("drops only the validation-only keywords, at every depth, and keeps the root closed", () => {
    const input = {
      $schema: "http://json-schema.org/draft-07/schema#",
      type: "object",
      additionalProperties: false,
      required: ["a"],
      properties: {
        a: { type: "string", minLength: 1, maxLength: 512, pattern: CONTROL, description: "A." },
        s: { type: "string", minLength: 1, maxLength: 960 },
        d: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
        n: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
        o: { type: "object", additionalProperties: false, properties: { q: { type: "string", minLength: 1 } }, required: ["q"] },
      },
    };
    expect(compactAdvertisedSchema(input)).toEqual({
      type: "object",
      additionalProperties: false,
      required: ["a"],
      properties: {
        a: { type: "string", description: "A." },
        s: { type: "string" },
        d: { type: "string" },
        n: { type: "integer", minimum: 0 },
        o: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
      },
    });
  });

  it("keeps every bound that tells a model something", () => {
    const input = {
      type: "object",
      additionalProperties: { type: "string" },
      properties: {
        s: { type: "string", minLength: 2, maxLength: 280, maximum: 10 },
        list: { type: "array", minItems: 1, maxItems: 20, items: { type: "string", enum: ["a", "b"] } },
      },
    };
    expect(compactAdvertisedSchema(input)).toEqual(input);
  });

  it("folds an anyOf of closed objects into one object with the shared required keys", () => {
    const principal = { type: "object", properties: { name: { type: "string", minLength: 1 }, principalId: { type: "string" } }, required: ["name"], additionalProperties: false };
    const group = { type: "object", properties: { name: { type: "string", minLength: 1 }, groupId: { type: "string" } }, required: ["name", "groupId"], additionalProperties: false };
    expect(compactAdvertisedSchema({ type: "array", items: { anyOf: [principal, group] } })).toEqual({
      type: "array",
      items: {
        type: "object",
        properties: { name: { type: "string" }, principalId: { type: "string" }, groupId: { type: "string" } },
        required: ["name"],
      },
    });
    // Two arms that disagree about one property, or a non-object arm, stay a union.
    const clash = { anyOf: [{ type: "object", properties: { a: { type: "string" } } }, { type: "object", properties: { a: { type: "integer" } } }] };
    expect(compactAdvertisedSchema(clash)).toEqual(clash);
    const mixed = { anyOf: [{ type: "object", properties: { a: { type: "string" } } }, { type: "string" }] };
    expect(compactAdvertisedSchema(mixed)).toEqual(mixed);
  });

  it("never drops an ARGUMENT whose name is a keyword", () => {
    const input = {
      type: "object",
      properties: {
        pattern: { type: "string" },
        $schema: { type: "string" },
        additionalProperties: { type: "boolean" },
      },
    };
    expect(compactAdvertisedSchema(input)).toEqual(input);
  });

  it("does not mutate its input", () => {
    const input = { $schema: "x", type: "object", properties: { a: { type: "integer", maximum: Number.MAX_SAFE_INTEGER } } };
    const copy = structuredClone(input);
    compactAdvertisedSchema(input);
    expect(input).toEqual(copy);
  });
});

describe("tools/list advertises the compact schema; tools/call still validates the full one", () => {
  async function connect(surface: McpSurface = oauthConnectorSurface()) {
    const server = createDraftmeshMcpServer(surface, { name: "compact", version: "1" });
    const client = new Client({ name: "compact", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    return { client, close: async () => { await client.close(); await server.close(); } };
  }

  it("no advertised schema carries a dropped keyword", async () => {
    const { client, close } = await connect();
    try {
      const wire = JSON.stringify((await client.listTools()).tools);
      expect(wire).not.toContain('"$schema"');
      expect(wire).toContain('"additionalProperties":false');
      expect(wire).not.toContain('"minLength":1');
      expect(wire).not.toContain('"maxLength":512');
      expect(wire).not.toContain('"maxLength":960');
      expect(wire).not.toContain('"pattern"');
      expect(wire).not.toContain('"anyOf"');
      expect(wire).not.toContain('"execution"');
      expect(wire).not.toContain(`"maximum":${Number.MAX_SAFE_INTEGER}`);
      // Closed at every root, and only there.
      for (const tool of (await client.listTools()).tools) {
        expect(tool.inputSchema.additionalProperties, tool.name).toBe(false);
        expect(JSON.stringify(tool.inputSchema.properties ?? {}), tool.name).not.toContain('"additionalProperties":false');
      }
    } finally {
      await close();
    }
  });

  it("an empty required string, an unknown key and a control character are still refused before the handler runs", async () => {
    const { client, close } = await connect();
    try {
      const empty = (await client.callTool({ name: "read_doc", arguments: { workspaceId: "", path: "a.md" } })) as CallToolResult;
      expect(empty.isError).toBe(true);
      expect(JSON.stringify(empty.content)).toMatch(/[Ii]nput validation error/);
      const plain = (await client.callTool({ name: "list_workspaces", arguments: {} })) as CallToolResult;
      expect(plain.isError ?? false, JSON.stringify(plain.content)).toBe(false);
      const unknown = (await client.callTool({ name: "list_workspaces", arguments: { surprise: 1 } })) as CallToolResult;
      expect(unknown.isError).toBe(true);
      expect(JSON.stringify(unknown.content)).toMatch(/[Uu]nrecognized key/);
      const control = (await client.callTool({
        name: "add_comment",
        arguments: { workspaceId: "ws", path: "a.md", baseVersionId: "v", anchor: { quote: "q" }, text: "t", mentions: [{ name: "bad\u0007name" }] },
      })) as CallToolResult;
      expect(control.isError).toBe(true);
      expect(JSON.stringify(control.content)).toMatch(/[Ii]nput validation error/);
    } finally {
      await close();
    }
  });

  // #943: what the advertised copy no longer states, the zod schema still
  // enforces. Each refusal is the text the server returned BEFORE the trim,
  // captured verbatim from the untrimmed build, one per class un-advertised.
  const base = { workspaceId: "ws", path: "a.md", baseVersionId: "v" };
  const before = (tool: string, detail: string) =>
    `MCP error -32602: Input validation error: Invalid arguments for tool ${tool}: ${detail}`;
  const refusals: Array<[string, string, Record<string, unknown>, string]> = [
    ["minLength: 1", "read_doc", { workspaceId: "", path: "a.md" },
      before("read_doc", "Too small: expected string to have >=1 characters at workspaceId")],
    ["maxLength: 512", "query_markers", { workspaceId: "ws", assignedTo: "x".repeat(513) },
      before("query_markers", "Too big: expected string to have <=512 characters at assignedTo")],
    ["maxLength: 960", "describe_doc", { workspaceId: "ws", path: "a.md", contentHash: "h", summary: "x".repeat(961) },
      before("describe_doc", "Too big: expected string to have <=960 characters at summary")],
    ["control-character pattern", "query_markers", { workspaceId: "ws", mentions: "a\u0007b" },
      before("query_markers", "must not contain control characters at mentions")],
    ["date pattern", "request_sign_off", { ...base, assignedTo: { name: "A" }, dueDate: "tomorrow" },
      before("request_sign_off", "Invalid string: must match pattern /^\\d{4}-\\d{2}-\\d{2}$/ at dueDate")],
    ["nested additionalProperties", "add_comment", { ...base, anchor: { quote: "q", extra: 1 }, text: "t" },
      before("add_comment", 'Unrecognized key: "extra" at anchor')],
    ["mention union: principal and group in one ref", "add_comment", { ...base, anchor: { quote: "q" }, text: "t", mentions: [{ name: "A", principalId: "p", groupId: "g" }] },
      before("add_comment", "Invalid input at mentions[0]")],
    ["mention union: a group ref without a name", "add_comment", { ...base, anchor: { quote: "q" }, text: "t", mentions: [{ groupId: "g" }] },
      before("add_comment", "Invalid input at mentions[0]")],
  ];

  it.each(refusals)("still refuses %s with the same error", async (_label, name, args, expected) => {
    const { client, close } = await connect();
    try {
      const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
      expect(result.isError).toBe(true);
      expect(result.content).toEqual([{ type: "text", text: expected }]);
    } finally {
      await close();
    }
  });

  it("leaves changedSince off a door with no change feed, and still refuses it there exactly as before", async () => {
    const mapTool = async (surface: McpSurface) => {
      const { client, close } = await connect(surface);
      try {
        return (await client.listTools()).tools.find((tool) => tool.name === "read_workspace_map");
      } finally {
        await close();
      }
    };
    const without = createFakeSurface();
    expect(Object.keys((await mapTool(without))?.inputSchema.properties ?? {})).not.toContain("changedSince");
    const withFeed = createFakeSurface({ workspaceChanges: async () => ({ ok: true, value: { changed: [] } }) });
    expect(Object.keys((await mapTool(withFeed))?.inputSchema.properties ?? {})).toContain("changedSince");

    const { client, close } = await connect(without);
    try {
      const refused = (await client.callTool({
        name: "read_workspace_map",
        arguments: { workspaceId: WS_ID, changedSince: "v1" },
      })) as CallToolResult;
      expect(refused.isError).toBe(true);
      expect(JSON.stringify(refused.content)).toContain("bad_request");
      expect(JSON.stringify(refused.content)).toContain("not available on this host");
    } finally {
      await close();
    }
  });

  // The projection only loosens: a call the server accepts validates against
  // what tools/list advertised, on every hosted posture.
  const accepted: Record<string, Record<string, unknown>> = {
    whoami: { workspaceId: "ws", path: "a.md" },
    list_people: { workspaceId: "ws", path: "a.md", query: "Raj" },
    list_workspaces: { verbose: true },
    list_docs: { workspaceId: "ws", pageSize: 10, cursor: "c", verbose: false },
    read_doc: { workspaceId: "ws", path: "a.md", offset: 0, limit: 100, section: "intro" },
    read_workspace_map: { workspaceId: "ws", path: "specs", depth: 2, format: "json" },
    read_doc_version: { workspaceId: "ws", path: "a.md", versionId: "v1" },
    read_asset: { workspaceId: "ws", path: "img/a.png", docPath: "a.md" },
    read_history: { workspaceId: "ws", path: "a.md", pageSize: 5, cursor: "c" },
    query_markers: { workspaceId: "ws", assignedTo: "me", mentions: "p1", status: "open", type: "question" },
    find_questions: { workspaceId: "ws", path: "a.md" },
    search_docs: { workspaceId: "ws", query: "plan", mode: "text", limit: 5, verbose: true },
    add_comment: {
      ...base, anchor: { quote: "q", spliceByteOffset: 3 }, text: "t",
      mentions: [{ name: "Raj", principalId: "p1", principalKind: "user" }, { name: "Legal", groupId: "g1" }, { name: "Ana" }],
    },
    ask_question: {
      ...base, anchor: { quote: "q" }, prompt: "Which?", options: ["A", "B"],
      assignedTo: { name: "Raj", principalId: "p1" }, mentions: [{ name: "Legal", groupId: "g1" }], requires: "addressee",
    },
    reply_to_marker: { ...base, markerId: "m1", text: "t", mentions: [{ name: "Raj", principalKind: "agent" }] },
    answer_question: { ...base, markerId: "m1", text: "A", because: "cheaper" },
    set_marker_status: { ...base, markerId: "m1", status: "resolved" },
    suggest_edit: { ...base, anchor: { quote: "q" }, op: "replace", replacement: "", note: "n", mentions: [{ name: "Raj" }] },
    decide_suggestion: { ...base, markerId: "m1", action: "reject", reason: "no", includeContent: false },
    request_sign_off: { ...base, assignedTo: { name: "Raj", principalId: "p1" }, note: "n", dueDate: "2026-12-01", requires: "human" },
    approve_doc: { ...base, decision: "changes_requested", note: "n" },
    rename_doc: { workspaceId: "ws", from: "a.md", to: "b.md", baseVersionId: "v1" },
    delete_doc: { ...base },
    rollback_doc: { workspaceId: "ws", path: "a.md", versionId: "v1" },
    save_doc: {
      ...base, content: "x", preserveMarkers: true, section: "s", append: true,
      edits: [{ find: "a", replace: "b" }], chunk: { id: "u1", index: 1, last: true },
    },
    describe_doc: { workspaceId: "ws", path: "a.md", contentHash: "h", summary: "One line." },
    create_workspace: { name: "N", kind: "project", partOf: ["w1"] },
    get_health: {},
    read_inbox: { workspaceId: "ws", since: "2026-11-21T00:00:00Z", limit: 50, cursor: "c" },
  };

  it("every call the server accepts validates against the advertised schema, on every hosted posture", async () => {
    const validator = new AjvJsonSchemaValidator();
    const seen = new Set<string>();
    for (const [posture, surface] of Object.entries(hostedSurfaces())) {
      const definitions = createToolDefinitions(surface) as Record<string, { inputSchema: { safeParse(v: unknown): { success: boolean } } }>;
      const { client, close } = await connect(surface);
      try {
        for (const tool of (await client.listTools()).tools) {
          const args = accepted[tool.name];
          expect(args, `${posture}: no accepted call for ${tool.name}`).toBeDefined();
          expect(definitions[tool.name]?.inputSchema.safeParse(args).success, `${posture}: zod accepts ${tool.name}`).toBe(true);
          const verdict = validator.getValidator(tool.inputSchema as never)(args);
          expect(verdict.valid, `${posture}: ${tool.name}: ${verdict.errorMessage ?? ""}`).toBe(true);
          seen.add(tool.name);
        }
      } finally {
        await close();
      }
    }
    // Phase 4: + approve_doc, rename_doc, delete_doc, rollback_doc.
    expect(seen.size).toBe(29);
  });
});
