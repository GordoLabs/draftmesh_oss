// `uiUrl` — the web-UI deep link a tool result carries so the agent can hand
// the human a working link (spec mcp-auto-daemon-design §4).
//
// The field is HOST-configured: with no `uiBaseUrl` it is absent from every
// result, which is what keeps the /v1 wire-parity bar intact on the cloud door
// and in every existing assertion over these shapes.

import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createDraftmeshMcpServer } from "../src/server.js";
import type { McpServerOptions } from "../src/server.js";
import type { McpSurface } from "../src/surface.js";
import { createFakeSurface, CREATED_WORKSPACE, MARKER, WS_ID } from "./fake-surface.js";

/** The shape run.ts binds once the daemon is listening. */
const BASE = "http://127.0.0.1:53421/";
const WITH_BASE: McpServerOptions = { uiBaseUrl: () => BASE };

async function withClient<T>(
  surface: McpSurface,
  opts: McpServerOptions,
  fn: (client: Client) => Promise<T>
): Promise<T> {
  const server = createDraftmeshMcpServer(surface, { name: "draftmesh", version: "0.0.0" }, opts);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-harness", version: "1.2.3" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

function payload(result: CallToolResult): Record<string, unknown> {
  const first = result.content[0];
  if (first === undefined || first.type !== "text") {
    throw new Error("expected a text content block");
  }
  expect(result.isError).toBeFalsy();
  return JSON.parse(first.text) as Record<string, unknown>;
}

async function callWith(
  opts: McpServerOptions,
  name: string,
  args: Record<string, unknown>,
  surface: McpSurface = createFakeSurface({ createWorkspace: {} })
): Promise<Record<string, unknown>> {
  return withClient(surface, opts, async (client) =>
    payload((await client.callTool({ name, arguments: args })) as CallToolResult)
  );
}

const COMMENT_ARGS = {
  workspaceId: WS_ID,
  path: "notes/spec.md",
  baseVersionId: "v-1",
  anchor: { quote: "Spec" },
  text: "Looks incomplete.",
};

const SUGGEST_ARGS = {
  workspaceId: WS_ID,
  path: "notes/spec.md",
  baseVersionId: "v-1",
  anchor: { quote: "Spec" },
  op: "replace",
  replacement: "Specification",
};

const SIGN_OFF_ARGS = {
  workspaceId: WS_ID,
  path: "notes/spec.md",
  baseVersionId: "v-1",
  assignedTo: { name: "Maya" },
};

const ASK_ARGS = {
  workspaceId: WS_ID,
  path: "notes/spec.md",
  baseVersionId: "v-1",
  anchor: { quote: "Spec" },
  prompt: "Which format?",
};

// #1181: the patch tools write to an EXISTING marker, and link the one the
// store answered with.
const REPLY_ARGS = {
  workspaceId: WS_ID,
  path: "notes/spec.md",
  baseVersionId: "v-1",
  markerId: MARKER.id,
  text: "Done.",
};

const ANSWER_ARGS = {
  workspaceId: WS_ID,
  path: "notes/spec.md",
  baseVersionId: "v-1",
  markerId: MARKER.id,
  text: "Markdown.",
};

const STATUS_ARGS = {
  workspaceId: WS_ID,
  path: "notes/spec.md",
  baseVersionId: "v-1",
  markerId: MARKER.id,
  status: "resolved",
};

describe("uiUrl with a configured UI base", () => {
  it("create_workspace links the CREATED workspace, with no doc param", async () => {
    const value = await callWith(WITH_BASE, "create_workspace", { name: "Meeting Notes" });
    expect(value["uiUrl"]).toBe(`${BASE}?openWs=${CREATED_WORKSPACE.ws}`);
    expect(value["ws"]).toBe(CREATED_WORKSPACE.ws);
  });

  it("read_doc and save_doc link the document", async () => {
    const read = await callWith(WITH_BASE, "read_doc", {
      workspaceId: WS_ID,
      path: "notes/spec.md",
    });
    // The path is percent-encoded by the shared builder, never spliced in raw.
    expect(read["uiUrl"]).toBe(`${BASE}?openWs=${WS_ID}&doc=notes%2Fspec.md`);
    // 127.0.0.1, never localhost: the web app's request base is the numeric
    // loopback, so a localhost link would be cross-origin to it.
    expect(read["uiUrl"]).toContain("127.0.0.1");
    expect(read["uiUrl"]).not.toContain("localhost");

    const saved = await callWith(WITH_BASE, "save_doc", {
      workspaceId: WS_ID,
      path: "notes/spec.md",
      baseVersionId: "v-1",
      content: "# Spec\n",
    });
    expect(saved["uiUrl"]).toBe(read["uiUrl"]);
    expect(saved["versionId"]).toBe("v-2");
  });

  it("neither read_doc nor save_doc carries a marker param", async () => {
    for (const value of [
      await callWith(WITH_BASE, "read_doc", { workspaceId: WS_ID, path: "notes/spec.md" }),
      await callWith(WITH_BASE, "save_doc", {
        workspaceId: WS_ID,
        path: "notes/spec.md",
        baseVersionId: "v-1",
        content: "# Spec\n",
      }),
    ]) {
      expect(value["uiUrl"]).not.toContain("marker");
    }
  });

  it("the marker-producing tools link the marker the STORE created", async () => {
    const expected = `${BASE}?openWs=${WS_ID}&doc=notes%2Fspec.md&marker=${MARKER.id}`;
    expect((await callWith(WITH_BASE, "add_comment", COMMENT_ARGS))["uiUrl"]).toBe(expected);
    expect((await callWith(WITH_BASE, "suggest_edit", SUGGEST_ARGS))["uiUrl"]).toBe(expected);
    expect((await callWith(WITH_BASE, "request_sign_off", SIGN_OFF_ARGS))["uiUrl"]).toBe(expected);
  });

  it("every marker-writing tool links its marker, patches included (#1181)", async () => {
    const expected = `${BASE}?openWs=${WS_ID}&doc=notes%2Fspec.md&marker=${MARKER.id}`;
    for (const [tool, args] of [
      ["ask_question", ASK_ARGS],
      ["reply_to_marker", REPLY_ARGS],
      ["answer_question", ANSWER_ARGS],
      ["set_marker_status", STATUS_ARGS],
    ] as const) {
      expect((await callWith(WITH_BASE, tool, args))["uiUrl"], tool).toBe(expected);
    }
  });

  it("leaves a tool that addresses no document alone", async () => {
    const listed = await callWith(WITH_BASE, "list_docs", { workspaceId: WS_ID });
    expect(listed).not.toHaveProperty("uiUrl");
  });

  it("a failed write carries no link", async () => {
    const surface = createFakeSurface({ saveError: { ok: false, error: { code: "precondition_failed" } } });
    const result = await withClient(surface, WITH_BASE, async (client) =>
      (await client.callTool({
        name: "save_doc",
        arguments: { workspaceId: WS_ID, path: "notes/spec.md", baseVersionId: "v-0", content: "x" },
      })) as CallToolResult
    );
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain("uiUrl");
  });
});

describe("uiUrl without a configured UI base", () => {
  // The cloud door's shape (spec Decisions #3), and every host that has not
  // started listening yet. Absent as a KEY, not present-and-undefined.
  const cases: { tool: string; args: Record<string, unknown> }[] = [
    { tool: "create_workspace", args: { name: "Meeting Notes" } },
    { tool: "read_doc", args: { workspaceId: WS_ID, path: "notes/spec.md" } },
    {
      tool: "save_doc",
      args: { workspaceId: WS_ID, path: "notes/spec.md", baseVersionId: "v-1", content: "# Spec\n" },
    },
    { tool: "add_comment", args: COMMENT_ARGS },
    { tool: "suggest_edit", args: SUGGEST_ARGS },
    { tool: "request_sign_off", args: SIGN_OFF_ARGS },
    { tool: "ask_question", args: ASK_ARGS },
    { tool: "reply_to_marker", args: REPLY_ARGS },
    { tool: "answer_question", args: ANSWER_ARGS },
    { tool: "set_marker_status", args: STATUS_ARGS },
  ];

  for (const { tool, args } of cases) {
    it(`${tool} omits the field entirely`, async () => {
      expect(await callWith({}, tool, args)).not.toHaveProperty("uiUrl");
      // A host that wired a getter which cannot answer yet (pre-listen) must
      // behave identically to one that wired none.
      expect(await callWith({ uiBaseUrl: () => undefined }, tool, args)).not.toHaveProperty("uiUrl");
    });
  }

  it("does not promise a uiUrl in the server instructions", async () => {
    const withoutBase = await withClient(createFakeSurface(), {}, async (client) =>
      client.getInstructions()
    );
    expect(withoutBase ?? "").not.toContain("uiUrl");

    const withBase = await withClient(createFakeSurface(), WITH_BASE, async (client) =>
      client.getInstructions()
    );
    expect(withBase ?? "").toContain("uiUrl");
  });
});
