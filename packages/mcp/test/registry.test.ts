import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { createDraftmeshMcpServer } from "../src/server.js";
import { createToolDefinitions, TOOL_DESCRIPTORS } from "../src/registry.js";
import type { DocResult, McpSurface } from "../src/surface.js";
import { createFakeSurface } from "./fake-surface.js";
import { hostedSurfaceSnapshot } from "./helpers/hosted-surfaces.js";

const unavailable = async (): Promise<DocResult<never>> => ({
  ok: false,
  error: { code: "server_error" },
});

/** Each optional registration gate, plus the metadata branches on shared tools. */
const variants: Record<string, Partial<McpSurface>> = {
  base: {},
  create: { createWorkspace: unavailable },
  diagnostics: { diagnostics: { health: unavailable } },
  ownerDecide: { supportsDecideSuggestion: true, decideSuggestionGrantedBy: "document-owner" },
  localDecide: { supportsDecideSuggestion: true, decideSuggestionGrantedBy: "workspace-switch" },
  connectorDecide: { supportsDecideSuggestion: true, decideSuggestionGrantedBy: "user-opt-in" },
  roleDecide: { supportsDecideSuggestion: true, decideSuggestionGrantedBy: "role-policy" },
  semantic: { semantic: { search: unavailable } },
  changes: { workspaceChanges: unavailable },
  durableMap: { workspaceMap: { durable: true, load: async () => null, save: async () => undefined } },
  ephemeralMap: { workspaceMap: { load: async () => null, save: async () => undefined } },
};

const OAUTH_CONNECTOR_TOOLS = [
  "whoami", "list_people",
  "list_workspaces", "list_docs", "read_doc", "read_workspace_map",
  "read_doc_version", "read_asset", "read_history", "query_markers",
  "read_inbox", "find_questions", "search_docs", "add_comment", "ask_question",
  "reply_to_marker", "answer_question", "set_marker_status", "suggest_edit",
  "decide_suggestion", "request_sign_off", "save_doc", "describe_doc",
  "approve_doc", "rename_doc", "delete_doc", "rollback_doc",
  "create_workspace", "get_health",
];

async function listTools(overrides: Partial<McpSurface>) {
  const surface = Object.assign(createFakeSurface(), overrides);
  const server = createDraftmeshMcpServer(surface, { name: "fixture", version: "1" });
  const client = new Client({ name: "fixture", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    return await client.listTools();
  } finally {
    await client.close();
    await server.close();
  }
}

describe("tool registry wire compatibility", () => {
  it("keeps the OAuth connector's exact ordered list independently of registry-derived groups", async () => {
    // #1407: the hosted door's widest posture, now that the local daemon door
    // (and the four tools only it served) is gone.
    expect((await hostedSurfaceSnapshot()).tools.map((tool) => tool.name)).toEqual(OAUTH_CONNECTOR_TOOLS);
  });

  it("keeps group ordering contiguous and names unique except for task door variants", () => {
    const groups = new Map<string, number[]>();
    for (const descriptor of TOOL_DESCRIPTORS) {
      const positions = groups.get(descriptor.group) ?? [];
      positions.push(descriptor.groupOrder);
      groups.set(descriptor.group, positions);
    }
    for (const positions of groups.values()) {
      expect(positions.sort((a, b) => a - b)).toEqual(positions.map((_, index) => index));
    }
    // Phase 4: + approve_doc, rename_doc, delete_doc, rollback_doc.
    expect(TOOL_DESCRIPTORS).toHaveLength(29);
    expect(new Set(TOOL_DESCRIPTORS.map((tool) => tool.name)).size).toBe(29);
    // #1407: no tool is served by the deleted local door alone.
    expect(TOOL_DESCRIPTORS.map((tool): string => tool.door)).not.toContain("local");
  });

  it("bounds descriptions across every capability and authority variant", () => {
    for (const [name, surface] of Object.entries(variants)) {
      // Include unavailable descriptors too.
      for (const tool of Object.values(createToolDefinitions(surface))) {
        expect(tool.description.length, name + ": " + tool.name).toBeLessThanOrEqual(300);
        expect(tool.description.length, name + ": " + tool.name).toBeGreaterThan(0);
      }
    }
  });

  it("keeps decide_suggestion includeContent optional, boolean and strict", () => {
    const schema = createToolDefinitions({ supportsDecideSuggestion: true })
      .decide_suggestion.inputSchema;
    const required = {
      workspaceId: "ws",
      path: "spec.md",
      baseVersionId: "v-1",
      markerId: "s-1",
    };
    expect(schema.safeParse({ ...required, action: "accept" }).success).toBe(true);
    expect(schema.safeParse({ ...required, action: "accept", includeContent: false }).success)
      .toBe(true);
    expect(schema.safeParse({ ...required, action: "reject", includeContent: true }).success)
      .toBe(true);
    expect(schema.safeParse({ ...required, action: "reject", includeContent: "false" }).success)
      .toBe(false);
    expect(schema.safeParse({ ...required, action: "reject", includeContent: false, extra: true }).success)
      .toBe(false);
  });

  it("#1171: decide_suggestion takes an optional reason string capped at 1000", () => {
    const schema = createToolDefinitions({ supportsDecideSuggestion: true })
      .decide_suggestion.inputSchema;
    const required = { workspaceId: "ws", path: "spec.md", baseVersionId: "v-1", markerId: "s-1" };
    expect(schema.safeParse({ ...required, action: "reject", reason: "Out of scope" }).success).toBe(true);
    expect(schema.safeParse({ ...required, action: "reject", reason: "x".repeat(1000) }).success).toBe(true);
    expect(schema.safeParse({ ...required, action: "reject", reason: "x".repeat(1001) }).success).toBe(false);
    expect(schema.safeParse({ ...required, action: "reject", reason: 42 }).success).toBe(false);
    // Accept + reason is refused by the handler (so the agent is told why), not the schema.
    expect(schema.safeParse({ ...required, action: "accept", reason: "x" }).success).toBe(true);
    const description = schema.shape.reason.description ?? "";
    expect(description).toContain("read_history");
  });

  it("#1173: answer_question takes an optional because string; read_history says decisions carry it", () => {
    const defs = createToolDefinitions({});
    const schema = defs.answer_question.inputSchema;
    const required = { workspaceId: "ws", path: "spec.md", baseVersionId: "v-1", markerId: "q-1", text: "Yes" };
    expect(schema.safeParse(required).success).toBe(true);
    expect(schema.safeParse({ ...required, because: "Dec 1" }).success).toBe(true);
    expect(schema.safeParse({ ...required, because: 7 }).success).toBe(false);
    expect(defs.read_history.description).toContain("reject reason");
    expect(defs.read_history.description.length).toBeLessThanOrEqual(300);
  });

  it("preserves schemas, registration and ordering while compressing prose", async () => {
    function schemaContract(value: unknown, root: unknown = value): unknown {
      if (Array.isArray(value)) return value.map((item) => schemaContract(item, root));
      if (value !== null && typeof value === "object") {
        let record = value as Record<string, unknown>;
        // Removing .describe can let the SDK reuse identical schemas via $ref.
        // Compare the resolved constraints, not incidental schema deduplication.
        if (typeof record.$ref === "string") {
          expect(record.$ref).toMatch(/^#\//);
          let target = root;
          for (const part of record.$ref.slice(2).split("/")) {
            const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
            expect(target).toBeTypeOf("object");
            target = (target as Record<string, unknown>)[key];
          }
          expect(target).toBeTypeOf("object");
          const { $ref: _reference, ...siblings } = record;
          record = { ...(target as Record<string, unknown>), ...siblings };
        }
        return Object.fromEntries(Object.entries(record)
          .filter(([key]) => key !== "description")
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([key, item]) => [key, schemaContract(item, key === "inputSchema" ? item : root)]));
      }
      return value;
    }
    const fingerprints: Record<string, string> = {};
    const samples = { oauthConnector: { tools: (await hostedSurfaceSnapshot()).tools } };
    for (const [name, surface] of Object.entries(variants)) {
      Object.assign(samples, { [name]: await listTools(surface) });
    }
    for (const [name, sample] of Object.entries(samples)) {
      fingerprints[name] = createHash("sha256")
        .update(JSON.stringify(schemaContract(sample))).digest("hex");
    }
    // Captured from HEAD before Phase 2 compression, with descriptions removed
    // and local refs expanded. Names, titles, tool ordering, validation and
    // required/optional fields remain pinned independently of the new prose.
    // Re-pinned for #588: read_doc gains optional offset/limit; all previous constraints stay pinned.
    // Re-pinned for #707: the kind enum gains memory, and every variant gains remember (the
    // fake surface supplies it by default); the equivalence classes between variants are unchanged.
    // Re-pinned for #587 Phase 2: additive section/append/edits save arguments.
    // The baseline at 247935c1 already failed because earlier additive schema work had not
    // re-pinned this table. This repin captures that current baseline plus #871: includeContent
    // changes exactly the three decide-authority variants and the local snapshot.
    // Re-pinned for #999: list_workspaces, list_docs and search_docs gain an optional
    // `verbose` boolean in every variant; the equivalence classes are unchanged.
    // Re-pinned for #1173/#1171: answer_question gains an optional `because` string in every
    // variant, and decide_suggestion an optional `reason` (maxLength 1000) in the three
    // decide-authority variants and the local snapshot; the equivalence classes are unchanged.
    // Re-pinned for the zod 4 move (GHSA-mrhx-c7xc-m3w5): with refs expanded, the only
    // constraint change is `maximum: 9007199254740991` on the four `.int()` fields
    // (spliceByteOffset x3, save_doc chunk.index), since zod 4 integers are safe integers;
    // the equivalence classes are unchanged.
    // #1407: the local door went, and with it the `local` snapshot sample and the
    // register / createAndRegister / watch / cloudAuth / localTask / bothTasks
    // variants; the hosted OAuth connector's list is pinned in its place. Every
    // other fingerprint is unchanged.
    // Re-pinned for #1407 Phase 3 (the tools/list budget): the advertised copy drops `$schema`,
    // the `maximum: 9007199254740991` `.int()` bound and the control-character pattern on
    // principal refs (advertised-schema.ts); zod still enforces both bounds. Every hash moved
    // together, so the equivalence classes between variants are unchanged.
    // Re-pinned for #943 stage A (U1+U2): titles are shorter, and the advertised copy also
    // drops `minLength: 1`, the 512/960 `maxLength` bounds, every `pattern`, nested
    // `additionalProperties: false` and the default `execution`, and folds the mention union
    // into one object; zod still enforces every one (advertised-schema.test.ts). One class
    // split on purpose: `changes` (a surface with a change feed) now differs from `base`,
    // because `changedSince` is advertised only where a change feed serves it. Every other
    // equivalence class is unchanged.
    // Re-pinned for read_inbox (specs/agent-inbox-on-mcp-design.md): every variant gains the
    // tool, because the fake surface states inbox scopes by default as every posture but a
    // task callback does. With the tool filtered out, every fingerprint is the one above it
    // byte for byte (descriptions are not hashed, so the prose cuts that made room for it on
    // the agent credentials move nothing here); the equivalence classes are unchanged.
    // Re-pinned for the OSS cut: remember, the six workspace-link tools, read_diagnostics,
    // connect_receiver, receive_review and complete_task are gone, and with them the
    // link / unlink / relate / unrelate / requestLink / withdrawLink / receiver* / task
    // variants. Every surviving hash moved (the default surface no longer lists remember);
    // the equivalence classes between the surviving variants are unchanged.
    // Re-pinned for Phase 4 (peer agents): every variant gains approve_doc, rename_doc,
    // delete_doc and rollback_doc (ungated), whoami gains optional workspaceId/path, and
    // ask_question / request_sign_off gain an optional `requires` enum. The new roleDecide
    // variant (the OSS door's "role-policy" authority) joins the decide class; every other
    // equivalence class is unchanged.
    expect(fingerprints).toEqual({
      base: "7d61d64ab43910fe6286d3d6a087ad8540c96c6c4efad1950193441f23a9d51f",
      create: "15b9b2cf556b2efe3e1f617fe24b60472775b9d964ba18007602e7527ba05cc2",
      diagnostics: "4b42427d75688e187308f16c64f33cd64ad5c499579976fd894b401915697ec0",
      ownerDecide: "b2a9bc77ec913fc47c42f0e69781e5f9c03ba6771c116045c8533e91f8068a67",
      localDecide: "b2a9bc77ec913fc47c42f0e69781e5f9c03ba6771c116045c8533e91f8068a67",
      connectorDecide: "b2a9bc77ec913fc47c42f0e69781e5f9c03ba6771c116045c8533e91f8068a67",
      roleDecide: "b2a9bc77ec913fc47c42f0e69781e5f9c03ba6771c116045c8533e91f8068a67",
      semantic: "7d61d64ab43910fe6286d3d6a087ad8540c96c6c4efad1950193441f23a9d51f",
      changes: "cd2e8d28415789af103150cd2145ac6556396cded70c7ecb48a72d6edd2efd08",
      durableMap: "7d61d64ab43910fe6286d3d6a087ad8540c96c6c4efad1950193441f23a9d51f",
      ephemeralMap: "7d61d64ab43910fe6286d3d6a087ad8540c96c6c4efad1950193441f23a9d51f",
      // A schema hash, not a credential: the key name trips the secret scan's generic-api-key rule.
      oauthConnector: "3db39e304e4225caad338afd2816c0d60732a06350487c707738b45d1e69567d", // gitleaks:allow
    });
  });
});
