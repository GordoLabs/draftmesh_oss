// The six write tools (AGENT-002): agent attribution through the existing
// supplied-author wire fields, the declared-identity fallback chain, the
// suggest-don't-decide boundary, and machine-readable staleness.

import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { classifyError } from "@draftmesh/contracts";
import { textContentHash } from "@draftmesh/engine/docs/content-hash";
import { createDraftmeshMcpServer, MCP_TOOL_NAMES } from "../src/server.js";
import type { McpServerOptions } from "../src/server.js";
import type { McpSurface } from "../src/surface.js";
import { createFakeSurface, PRINCIPAL, WS_ID, type FakeSurface } from "./fake-surface.js";

const DECLARED = "Aria — research agent";

async function connect(surface: McpSurface, opts: McpServerOptions = {}): Promise<Client> {
  const server = createDraftmeshMcpServer(surface, { name: "draftmesh", version: "0.0.0" }, opts);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-harness", version: "1.2.3" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

async function withClient<T>(
  surface: McpSurface,
  opts: McpServerOptions,
  fn: (client: Client) => Promise<T>
): Promise<T> {
  const client = await connect(surface, opts);
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

function payload(result: CallToolResult): unknown {
  const first = result.content[0];
  if (first === undefined || first.type !== "text") {
    throw new Error("expected a text content block");
  }
  return JSON.parse(first.text);
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>
): Promise<CallToolResult> {
  return (await client.callTool({ name, arguments: args })) as CallToolResult;
}

const COMMENT_ARGS = {
  workspaceId: WS_ID,
  path: "spec.md",
  baseVersionId: "v-1",
  anchor: { quote: "Spec" },
  text: "Looks incomplete.",
};

describe("add_comment", () => {
  it("lands a comment marker stamped with the declared agent identity", async () => {
    const surface = createFakeSurface();
    const result = await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "add_comment", COMMENT_ARGS)
    );

    expect(result.isError).toBeFalsy();
    expect(surface.addMarkerCalls).toHaveLength(1);
    const { path, input } = surface.addMarkerCalls[0]!;
    expect(path).toBe("spec.md");
    // The supplied-author path of resolveAuthorStamp, via existing wire
    // fields — the story's zero-new-stamping-code criterion.
    expect(input.author).toBe(DECLARED);
    expect(input.principalKind).toBe("agent");
    expect(input.principalId).toBe("agent-aria-research-agent");
    expect(input.type).toBe("comment");
    expect(input.baseVersionId).toBe("v-1");
    expect(input.payload).toEqual({ text: "Looks incomplete." });
    // Omitted offset defaults to 0 — the quote drives placement.
    expect(input.anchor).toEqual({ quote: "Spec", spliceByteOffset: 0 });
  });

  it("asks the store to refuse an absent quote only when the agent gave no offset (#1245)", async () => {
    const question = {
      workspaceId: WS_ID, path: "spec.md", baseVersionId: "v-1", anchor: { quote: "Spec" }, prompt: "Which day?",
    };
    const surface = createFakeSurface();
    await withClient(surface, { declaredAgentName: DECLARED }, async (client) => {
      await call(client, "add_comment", COMMENT_ARGS);
      await call(client, "add_comment", { ...COMMENT_ARGS, anchor: { quote: "Spec", spliceByteOffset: 4 } });
      await call(client, "ask_question", question);
      await call(client, "ask_question", { ...question, anchor: { quote: "Spec", spliceByteOffset: 4 } });
    });
    expect(surface.addMarkerCalls.map(({ input }) => input.requireAnchor)).toEqual([true, undefined, true, undefined]);
  });

  it("resolves the store document-grained with the marker_comment op", async () => {
    const surface = createFakeSurface();
    await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "add_comment", COMMENT_ARGS)
    );
    expect(surface.resolveCalls).toEqual([
      { workspaceId: WS_ID, ctx: { docPath: "spec.md", docOp: "marker_comment" } },
    ]);
  });

  it("returns the marker + versionId wire shape verbatim", async () => {
    const surface = createFakeSurface();
    const result = await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "add_comment", COMMENT_ARGS)
    );
    expect(payload(result)).toMatchObject({ versionId: "v-2", marker: { id: "m-1" } });
  });
});

// ---------------------------------------------------------------------------
// Mentions (issue #163 D6): principal refs or group refs, hints not grants.
// The groupId-XOR-principalId/principalKind rule the daemon answers with 400
// is structural in the tool schema, so a bad ref never reaches the store.
// ---------------------------------------------------------------------------

describe("mentions on marker writes", () => {
  const MENTIONS = [
    { name: "Priya", principalId: "p-priya", principalKind: "user" },
    { name: "Docs Guild", groupId: "grp-docs" },
  ];

  it("add_comment forwards principal and group refs into the marker body", async () => {
    const surface = createFakeSurface();
    const result = await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "add_comment", { ...COMMENT_ARGS, mentions: MENTIONS })
    );
    expect(result.isError).toBeFalsy();
    expect(surface.addMarkerCalls[0]!.input.mentions).toEqual(MENTIONS);
  });

  it("add_comment without mentions sends no mentions key at all", async () => {
    const surface = createFakeSurface();
    await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "add_comment", COMMENT_ARGS)
    );
    // Absent, not `undefined`: a downstream `"mentions" in body` must see absence.
    expect("mentions" in surface.addMarkerCalls[0]!.input).toBe(false);
  });

  it("reply_to_marker carries mentions on the appended reply", async () => {
    const surface = createFakeSurface();
    const result = await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "reply_to_marker", {
        workspaceId: WS_ID,
        path: "spec.md",
        baseVersionId: "v-1",
        markerId: "m-1",
        text: "Agreed.",
        mentions: [{ name: "Docs Guild", groupId: "grp-docs" }],
      })
    );
    expect(result.isError).toBeFalsy();
    expect(surface.patchMarkerCalls[0]!.input.addReply?.mentions).toEqual([
      { name: "Docs Guild", groupId: "grp-docs" },
    ]);
  });

  it("suggest_edit carries mentions on the suggestion marker", async () => {
    const surface = createFakeSurface();
    const result = await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "suggest_edit", {
        workspaceId: WS_ID,
        path: "spec.md",
        baseVersionId: "v-1",
        anchor: { quote: "Spec" },
        op: "delete",
        mentions: [{ name: "Priya", principalId: "p-priya" }],
      })
    );
    expect(result.isError).toBeFalsy();
    expect(surface.addMarkerCalls[0]!.input.mentions).toEqual([
      { name: "Priya", principalId: "p-priya" },
    ]);
  });

  it("rejects malformed refs at the schema, before any store call", async () => {
    const surface = createFakeSurface();
    await withClient(surface, { declaredAgentName: DECLARED }, async (client) => {
      const badRefs: unknown[] = [
        // The XOR: a group ref must carry neither principalId nor principalKind.
        { name: "Docs Guild", groupId: "grp-docs", principalId: "p-priya" },
        { name: "Docs Guild", groupId: "grp-docs", principalKind: "user" },
        // A ref with no name is not addressable.
        { groupId: "grp-docs" },
        { principalId: "p-priya" },
        // Empty and control-character fields (isValidPrincipalField bounds).
        { name: "Docs Guild", groupId: "" },
        { name: "Priya\n", principalId: "p-priya" },
        // Unknown keys are rejected — the ref shapes are closed.
        { name: "Priya", email: "priya@example.com" },
      ];
      for (const ref of badRefs) {
        const result = await call(client, "add_comment", { ...COMMENT_ARGS, mentions: [ref] });
        expect(result.isError, `accepted ${JSON.stringify(ref)}`).toBe(true);
        expect((result.content[0] as { text: string }).text).toContain("Input validation error");
      }
      // The door's sanity cap: 21 refs is one too many.
      const overCap = Array.from({ length: 21 }, (_, i) => ({ name: `P${i}` }));
      const capped = await call(client, "add_comment", { ...COMMENT_ARGS, mentions: overCap });
      expect(capped.isError).toBe(true);
    });
    expect(surface.resolveCalls).toEqual([]);
    expect(surface.addMarkerCalls).toEqual([]);
  });
});

describe("identity is declared, not defaulted silently", () => {
  it("stamps client info (name + version) when no identity was declared", async () => {
    const surface = createFakeSurface();
    await withClient(surface, {}, (client) => call(client, "add_comment", COMMENT_ARGS));
    const { input } = surface.addMarkerCalls[0]!;
    // The honest generic derived from the MCP client info — never empty,
    // never the human ("Unknown" is structurally impossible).
    expect(input.author).toBe("test-harness 1.2.3");
    expect(input.principalKind).toBe("agent");
  });

  it("never lets the human session principal reach a write", async () => {
    const surface = createFakeSurface();
    await withClient(surface, {}, async (client) => {
      await call(client, "add_comment", COMMENT_ARGS);
      await call(client, "save_doc", {
        workspaceId: WS_ID,
        path: "spec.md",
        baseVersionId: "v-1",
        content: "# Spec v2\n",
      });
      await call(client, "set_marker_status", {
        workspaceId: WS_ID,
        path: "spec.md",
        baseVersionId: "v-1",
        markerId: "m-1",
        status: "resolved",
      });
    });

    // Every per-call principal is the agent session principal: even the one
    // write with no author wire fields (status-only patch) commits as the
    // agent, so the human's LocalPrincipal appears on no MCP-door write.
    const principals = [
      surface.addMarkerCalls[0]!.principal,
      surface.saveCalls[0]!.principal,
      surface.patchMarkerCalls[0]!.principal,
    ];
    for (const principal of principals) {
      expect(principal.displayName).toBe("test-harness 1.2.3");
      expect(principal.principalId).toBe("agent-test-harness-1.2.3");
      expect(principal.email).toBe("agent-test-harness-1.2.3@draftmesh.agent");
      expect(principal.displayName).not.toBe(PRINCIPAL.displayName);
    }
  });
});

describe("reply, answer, status", () => {
  it("reply_to_marker adds an attributed reply", async () => {
    const surface = createFakeSurface();
    await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "reply_to_marker", {
        workspaceId: WS_ID,
        path: "spec.md",
        baseVersionId: "v-1",
        markerId: "m-1",
        text: "Agreed.",
      })
    );
    const { markerId, input } = surface.patchMarkerCalls[0]!;
    expect(markerId).toBe("m-1");
    expect(input.addReply).toEqual({
      text: "Agreed.",
      author: DECLARED,
      principalKind: "agent",
      principalId: "agent-aria-research-agent",
    });
    expect(input.status).toBeUndefined();
  });

  it("answer_question lands the answer on the question's thread, attributed", async () => {
    const surface = createFakeSurface();
    await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "answer_question", {
        workspaceId: WS_ID,
        path: "spec.md",
        baseVersionId: "v-1",
        markerId: "m-q1",
        text: "Yes — confirmed against the spec.",
      })
    );
    const { markerId, input } = surface.patchMarkerCalls[0]!;
    expect(markerId).toBe("m-q1");
    expect(input.addReply?.author).toBe(DECLARED);
    expect(input.addReply?.principalKind).toBe("agent");
  });

  it("set_marker_status patches status and nothing else — never a decide action", async () => {
    const surface = createFakeSurface();
    await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "set_marker_status", {
        workspaceId: WS_ID,
        path: "spec.md",
        baseVersionId: "v-1",
        markerId: "m-1",
        status: "resolved",
      })
    );
    const { input } = surface.patchMarkerCalls[0]!;
    expect(input).toEqual({ baseVersionId: "v-1", status: "resolved" });
    // In particular: no `action` — accept/reject is not expressible here.
    expect("action" in input).toBe(false);
  });
});

describe("suggest_edit — suggest, never decide (ADR-016 §1)", () => {
  it("creates a suggestion marker, never a direct content change", async () => {
    const surface = createFakeSurface();
    await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "suggest_edit", {
        workspaceId: WS_ID,
        path: "spec.md",
        baseVersionId: "v-1",
        anchor: { quote: "Spec", spliceByteOffset: 2 },
        op: "replace",
        replacement: "Specification",
        note: "Spell it out.",
      })
    );
    expect(surface.saveCalls).toHaveLength(0);
    const { input } = surface.addMarkerCalls[0]!;
    expect(input.type).toBe("suggestion");
    expect(input.payload).toEqual({ op: "replace", replacement: "Specification", text: "Spell it out." });
    expect(input.author).toBe(DECLARED);
    expect(surface.resolveCalls[0]!.ctx.docOp).toBe("marker_suggest");
  });

  it("request_sign_off records the ASK — an approval_request addressed to a human", async () => {
    const surface = createFakeSurface();
    await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "request_sign_off", {
        workspaceId: WS_ID,
        path: "spec.md",
        baseVersionId: "v-1",
        assignedTo: { name: "Priya", principalId: "p-priya" },
        note: "Ready for your read of §3.",
      })
    );
    expect(surface.saveCalls).toHaveLength(0);
    const { input } = surface.addMarkerCalls[0]!;
    expect(input.type).toBe("approval_request");
    expect(input.assignedTo).toEqual({ name: "Priya", principalId: "p-priya" });
    // No decision field of any kind: the marker asks, it does not grant.
    expect(input.payload).toEqual({ note: "Ready for your read of §3." });
    // Doc-level: the anchor the engine ignores is sent empty, never a quote
    // the agent chose — a request is about the whole document.
    expect(input.anchor).toEqual({ quote: "", spliceByteOffset: 0 });
    expect(input.author).toBe(DECLARED);
    // Scoped as a comment write (MARKER_POST_SCOPE), not as an approval.
    expect(surface.resolveCalls[0]!.ctx.docOp).toBe("marker_comment");
  });

  // Issue #469: the optional due day rides on the payload, and a value that is
  // not shaped like a day is refused by the schema before any store call. A
  // well-shaped day that does not exist ("2026-02-30") is the store's refusal
  // (`computeAddMarker`), so the CLI keeps a plain `--due-date` string flag.
  it("request_sign_off carries an optional dueDate into the payload", async () => {
    const surface = createFakeSurface();
    await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "request_sign_off", {
        workspaceId: WS_ID,
        path: "spec.md",
        baseVersionId: "v-1",
        assignedTo: { name: "Priya", principalId: "p-priya" },
        note: "By Thursday.",
        dueDate: "2026-10-01",
      })
    );
    expect(surface.addMarkerCalls[0]!.input.payload).toEqual({
      note: "By Thursday.",
      dueDate: "2026-10-01",
    });
  });

  it("request_sign_off refuses a dueDate that is not shaped like a calendar day", async () => {
    const surface = createFakeSurface();
    await withClient(surface, {}, async (client) => {
      for (const dueDate of ["Thursday", "2026-10-01T09:00:00Z", "2026-1-5"]) {
        const result = await call(client, "request_sign_off", {
          workspaceId: WS_ID,
          path: "spec.md",
          baseVersionId: "v-1",
          assignedTo: { name: "Priya" },
          dueDate,
        });
        expect(result.isError, dueDate).toBe(true);
        expect((result.content[0] as { text: string }).text).toContain("Input validation error");
      }
    });
    expect(surface.addMarkerCalls).toEqual([]);
  });

  it("request_sign_off rejects a request nobody is addressed to, before any store call", async () => {
    const surface = createFakeSurface();
    await withClient(surface, {}, async (client) => {
      const cases: Record<string, unknown>[] = [
        // assignedTo omitted entirely — computeAddMarker would 400; the
        // schema says so first.
        { workspaceId: WS_ID, path: "spec.md", baseVersionId: "v-1" },
        // An id with no name: the name is the addressable half.
        {
          workspaceId: WS_ID,
          path: "spec.md",
          baseVersionId: "v-1",
          assignedTo: { principalId: "p-priya" },
        },
        // An anchor is not expressible — a request is never about a passage.
        {
          workspaceId: WS_ID,
          path: "spec.md",
          baseVersionId: "v-1",
          assignedTo: { name: "Priya" },
          anchor: { quote: "Spec" },
        },
        // A decision is not expressible either.
        {
          workspaceId: WS_ID,
          path: "spec.md",
          baseVersionId: "v-1",
          assignedTo: { name: "Priya" },
          decision: "approved",
        },
      ];
      for (const args of cases) {
        const result = await call(client, "request_sign_off", args);
        expect(result.isError, `accepted ${JSON.stringify(args)}`).toBe(true);
        expect((result.content[0] as { text: string }).text).toContain("Input validation error");
      }
    });
    expect(surface.resolveCalls).toEqual([]);
    expect(surface.addMarkerCalls).toEqual([]);
  });

  it("advertises no tool to accept or reject without the decide capability", async () => {
    // Phase 4: approve_doc and rollback_doc are peer tools (MCP_TOOL_NAMES
    // carries them); deciding a suggestion still needs the door capability.
    const names = await withClient(createFakeSurface(), {}, async (client) =>
      (await client.listTools()).tools.map((t) => t.name)
    );
    expect(names).toHaveLength(MCP_TOOL_NAMES.length);
    for (const name of names) {
      expect(name).not.toMatch(/(decide|accept|reject|approval|restore)/i);
    }
  });

  it("rejects a hand-crafted call to a non-advertised operation server-side", async () => {
    const surface = createFakeSurface();
    await withClient(surface, {}, async (client) => {
      for (const forbidden of ["decide_suggestion", "record_approval", "rollback"]) {
        const result = (await client.callTool({
          name: forbidden,
          arguments: { workspaceId: WS_ID },
        })) as CallToolResult;
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result.content)).toMatch(/does not offer|is not a DraftMesh tool/);
      }
    });
    // And nothing reached the store: the rejection is protocol-level.
    expect(surface.resolveCalls).toHaveLength(0);
  });
});

// Door-gated by `supportsDecideSuggestion` on BOTH doors that assert it: the
// hosted standing-agent surface (ADR-023, owner-granted per document) and the
// local daemon (#309, a per-workspace switch). What is asserted here is the
// mechanism both share — the marker_decide scope, the agent write principal,
// and a seam `forbidden` passed through verbatim.
describe("decide_suggestion — door-gated, seam-enforced (ADR-023, #309)", () => {
  it("an Accept answers the sign-offs it put out of date (#741 D12)", async () => {
    const outdated = [{ name: "Grace Okafor", decision: "approved" as const }];
    const surface = createFakeSurface({ supportsDecide: { outdated } });
    const result = await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "decide_suggestion", {
        workspaceId: WS_ID,
        path: "spec.md",
        baseVersionId: "v-1",
        markerId: "m-1",
        action: "accept",
        includeContent: false,
      })
    );
    expect(result.isError).toBeFalsy();
    expect(payload(result)).toMatchObject({ decision: "accepted", outdated });
  });

  it("returns content and bounded metadata by default, through the marker_decide scope", async () => {
    const surface = createFakeSurface({ supportsDecide: {} });
    const result = await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "decide_suggestion", {
        workspaceId: WS_ID,
        path: "spec.md",
        baseVersionId: "v-1",
        markerId: "m-1",
        action: "accept",
      })
    );
    expect(result.isError).toBeFalsy();
    expect(payload(result)).toEqual({
      versionId: "v-2",
      contentHash: textContentHash("spec.md", "# Spec\n"),
      decision: "accepted",
      markerId: "m-1",
      content: "# Spec\n",
    });
    // Scoped as the decide op — the grant arm rates it `edit`, and the seam
    // wrapper is what checks the owner's flag.
    expect(surface.resolveCalls[0]!.ctx.docOp).toBe("marker_decide");
    const { markerId, input, principal } = surface.decideCalls[0]!;
    expect(markerId).toBe("m-1");
    expect(input).toEqual({ baseVersionId: "v-1", action: "accept" });
    // The AGENT session principal, never the human's (the commit-attribution
    // fallback path — decide carries no author wire fields).
    expect(principal.email).toMatch(/@draftmesh\.agent$/);
  });

  it("returns a bounded reject result with a document uiUrl when includeContent is false", async () => {
    const surface = createFakeSurface({ supportsDecide: {} });
    const result = await withClient(
      surface,
      { declaredAgentName: DECLARED, uiBaseUrl: () => "https://app.example.test" },
      (client) =>
        call(client, "decide_suggestion", {
          workspaceId: WS_ID,
          path: "spec.md",
          baseVersionId: "v-1",
          markerId: "m-reject",
          action: "reject",
          includeContent: false,
        })
    );
    expect(result.isError).toBeFalsy();
    const bounded = payload(result) as Record<string, unknown>;
    expect(bounded).toMatchObject({
      versionId: "v-2",
      contentHash: textContentHash("spec.md", "# Spec\n"),
      decision: "rejected",
      markerId: "m-reject",
    });
    expect(bounded).not.toHaveProperty("content");
    const link = new URL(bounded["uiUrl"] as string);
    expect(link.origin).toBe("https://app.example.test");
    expect(link.searchParams.get("openWs")).toBe(WS_ID);
    expect(link.searchParams.get("doc")).toBe("spec.md");
    expect(link.searchParams.has("marker")).toBe(false);
  });

  it("keeps content when includeContent is explicitly true", async () => {
    const surface = createFakeSurface({ supportsDecide: {} });
    const result = await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "decide_suggestion", {
        workspaceId: WS_ID,
        path: "spec.md",
        baseVersionId: "v-1",
        markerId: "m-1",
        action: "accept",
        includeContent: true,
      })
    );
    expect(payload(result)).toMatchObject({ content: "# Spec\n", decision: "accepted" });
  });

  it("keeps the decide input strict after adding includeContent", async () => {
    const surface = createFakeSurface({ supportsDecide: {} });
    const result = await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "decide_suggestion", {
        workspaceId: WS_ID,
        path: "spec.md",
        baseVersionId: "v-1",
        markerId: "m-1",
        action: "accept",
        includeContent: false,
        unexpected: true,
      })
    );
    expect(result.isError).toBe(true);
    expect(surface.decideCalls).toEqual([]);
  });

  it("#1171: a reject reason is trimmed, passed to the store, and echoed in the result", async () => {
    const surface = createFakeSurface({ supportsDecide: {} });
    const result = await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "decide_suggestion", {
        workspaceId: WS_ID,
        path: "spec.md",
        baseVersionId: "v-1",
        markerId: "m-reject",
        action: "reject",
        reason: "  Out of scope for v1 ",
        includeContent: false,
      })
    );
    expect(result.isError).toBeFalsy();
    expect(surface.decideCalls[0]!.input).toEqual({
      baseVersionId: "v-1",
      action: "reject",
      reason: "Out of scope for v1",
    });
    expect(payload(result)).toMatchObject({ decision: "rejected", markerId: "m-reject", reason: "Out of scope for v1" });
  });

  it("#1171: a blank reason is absent — no reason in the input or the result", async () => {
    const surface = createFakeSurface({ supportsDecide: {} });
    const result = await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "decide_suggestion", {
        workspaceId: WS_ID,
        path: "spec.md",
        baseVersionId: "v-1",
        markerId: "m-reject",
        action: "reject",
        reason: "   ",
      })
    );
    expect(result.isError).toBeFalsy();
    expect(surface.decideCalls[0]!.input).toEqual({ baseVersionId: "v-1", action: "reject" });
    expect(payload(result)).not.toHaveProperty("reason");
  });

  it("#1171: an accept with a reason is refused bad_request before any store call", async () => {
    const surface = createFakeSurface({ supportsDecide: {} });
    const result = await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "decide_suggestion", {
        workspaceId: WS_ID,
        path: "spec.md",
        baseVersionId: "v-1",
        markerId: "m-1",
        action: "accept",
        reason: "because",
      })
    );
    expect(result.isError).toBe(true);
    const envelope = payload(result) as { code: string; detail?: string };
    expect(envelope.code).toBe("bad_request");
    expect(envelope.detail).toContain("reason applies only to reject");
    expect(surface.decideCalls).toEqual([]);
  });

  it("#1171: an over-cap reason is refused by the schema", async () => {
    const surface = createFakeSurface({ supportsDecide: {} });
    const result = await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "decide_suggestion", {
        workspaceId: WS_ID,
        path: "spec.md",
        baseVersionId: "v-1",
        markerId: "m-1",
        action: "reject",
        reason: "x".repeat(1001),
      })
    );
    expect(result.isError).toBe(true);
    expect(surface.decideCalls).toEqual([]);
  });

  it("surfaces the seam's forbidden verbatim — an unflagged grant is not an error to retry", async () => {
    const surface = createFakeSurface({
      supportsDecide: { error: { ok: false, error: { code: "forbidden" } } },
    });
    const result = await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "decide_suggestion", {
        workspaceId: WS_ID,
        path: "spec.md",
        baseVersionId: "v-1",
        markerId: "m-1",
        action: "reject",
      })
    );
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("forbidden");
  });
});

describe("save_doc", () => {
  it("saves with the agent author wire fields (IDENT-005 seam)", async () => {
    const surface = createFakeSurface();
    const result = await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "save_doc", {
        workspaceId: WS_ID,
        path: "spec.md",
        baseVersionId: "v-1",
        content: "# Spec v2\n",
      })
    );
    expect(result.isError).toBeFalsy();
    expect(payload(result)).toEqual({ versionId: "v-2" });
    const { body } = surface.saveCalls[0]!;
    expect(body).toEqual({
      content: "# Spec v2\n",
      baseVersionId: "v-1",
      author: DECLARED,
      principalKind: "agent",
      principalId: "agent-aria-research-agent",
    });
    expect(surface.resolveCalls[0]!.ctx.docOp).toBe("save");
  });

  it("names the open markers whose quoted text the save removed (issue #453)", async () => {
    const surface = createFakeSurface();
    const question =
      '<!-- @draftmesh{"type":"question","id":"q-1","author":null,"anchor":"I have not decided","status":"open","payload":{"prompt":"When?"}} -->';
    const kept = await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "save_doc", {
        workspaceId: WS_ID,
        path: "spec.md",
        baseVersionId: "v-1",
        content: `On pricing I have not decided yet.\n${question}\n`,
      })
    );
    expect(payload(kept)).toEqual({ versionId: "v-2" });

    const result = await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "save_doc", {
        workspaceId: WS_ID,
        path: "spec.md",
        baseVersionId: "v-1",
        content: `Pricing is settled.\n${question}\n`,
      })
    );
    expect(result.isError).toBeFalsy();
    expect(payload(result)).toEqual({
      versionId: "v-2",
      orphanedMarkers: [{ markerId: "q-1", type: "question", quote: "I have not decided" }],
    });
  });

  it("never lists a marker the store re-anchored as orphaned, and passes reanchoredMarkers through (#1295)", async () => {
    const before = "| Boss wall at port | 2.60 mm | | **TBD** |";
    const after = "| Boss wall at port | 2.68 mm | | **TBD** |";
    const moved = [{ markerId: "c-hold", type: "comment" as const, from: before, to: after }];
    const surface = createFakeSurface({ saveReanchored: moved });
    const comment = `<!-- @draftmesh{"type":"comment","id":"c-hold","author":null,"anchor":${JSON.stringify(before)},"status":"open","payload":{"text":"Hold"}} -->`;
    const question =
      '<!-- @draftmesh{"type":"question","id":"q-1","author":null,"anchor":"I have not decided","status":"open","payload":{"prompt":"When?"}} -->';
    const result = await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "save_doc", {
        workspaceId: WS_ID,
        path: "spec.md",
        baseVersionId: "v-1",
        // As sent, both quotes are gone; the store moved only the comment.
        content: `| Feature | Value | Owner | Status |\n| --- | --- | --- | --- |\n${after}\n${comment}\n\nPricing is settled.\n${question}\n`,
      })
    );
    expect(result.isError).toBeFalsy();
    expect(payload(result)).toMatchObject({
      versionId: "v-2",
      reanchoredMarkers: moved,
      orphanedMarkers: [{ markerId: "q-1", type: "question", quote: "I have not decided" }],
    });
  });

  it("passes the store's outdated sign-offs through (#741 D12)", async () => {
    const outdated = [{ name: "Grace Okafor", decision: "approved" as const }];
    const surface = createFakeSurface({ saveOutdated: outdated });
    const result = await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "save_doc", { workspaceId: WS_ID, path: "spec.md", baseVersionId: "v-1", content: "# Spec\n\nEdited.\n" })
    );
    expect(result.isError).toBeFalsy();
    expect(payload(result)).toMatchObject({ versionId: "v-2", outdated });
  });

  it("maps a stale base to the machine-readable staleness envelope with re-read guidance", async () => {
    const surface = createFakeSurface({
      saveError: { ok: false, error: { code: "precondition_failed" } },
    });
    const result = await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "save_doc", {
        workspaceId: WS_ID,
        path: "spec.md",
        baseVersionId: "v-stale",
        content: "# Spec v2\n",
      })
    );

    expect(result.isError).toBe(true);
    const envelope = payload(result) as {
      code: string;
      action: string;
      retryable: boolean;
      message: string;
    };
    // {code, action, retryable} are the shared classification, untouched.
    const classified = classifyError("precondition_failed");
    expect(envelope.code).toBe("precondition_failed");
    expect(envelope.action).toBe(classified.action);
    expect(envelope.retryable).toBe(classified.retryable);
    // ...and the message carries the mechanical protocol: re-read, re-apply,
    // retry — nothing discarded.
    expect(envelope.message).toContain("read_doc");
    expect(envelope.message).toContain("baseVersionId");
    expect(envelope.message).toContain("nothing was lost");
  });
});

// ---------------------------------------------------------------------------
// JSON data files carry no markers (json-doc-support design §5): every
// marker-writing tool refuses a `.json` path BEFORE any store round trip, and
// names save_doc as the alternative — an agent that only sees a bare 400 will
// retry the same call.
// ---------------------------------------------------------------------------

const markerToolCalls: [string, Record<string, unknown>][] = [
  // Each arg set is the tool's happy-path case above with `path` swapped: the
  // schemas are strictObject, so a shared superset would be rejected for
  // unknown keys before the gate ever ran.
  ["add_comment", { ...COMMENT_ARGS, path: "data.json" }],
  [
    "reply_to_marker",
    {
      workspaceId: WS_ID,
      path: "data.json",
      baseVersionId: "v-1",
      markerId: "m-1",
      text: "Agreed.",
    },
  ],
  [
    "answer_question",
    {
      workspaceId: WS_ID,
      path: "data.json",
      baseVersionId: "v-1",
      markerId: "m-q1",
      text: "Yes — confirmed against the spec.",
    },
  ],
  [
    "set_marker_status",
    {
      workspaceId: WS_ID,
      path: "data.json",
      baseVersionId: "v-1",
      markerId: "m-1",
      status: "resolved",
    },
  ],
  [
    "suggest_edit",
    {
      workspaceId: WS_ID,
      path: "data.json",
      baseVersionId: "v-1",
      anchor: { quote: "Spec", spliceByteOffset: 2 },
      op: "replace",
      replacement: "Specification",
    },
  ],
  [
    "request_sign_off",
    {
      workspaceId: WS_ID,
      path: "data.json",
      baseVersionId: "v-1",
      assignedTo: { name: "Priya" },
    },
  ],
];

describe("marker tools on json paths", () => {
  for (const [tool, args] of markerToolCalls) {
    it(`${tool} refuses a .json path with unsupported_format`, async () => {
      const surface = createFakeSurface();
      const result = await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
        call(client, tool, args)
      );

      expect(result.isError).toBe(true);
      const envelope = payload(result) as { code: string; detail?: string };
      expect(envelope.code).toBe("unsupported_format");
      expect(envelope.detail).toContain("save_doc");
      // Refused in the adapter: no store was even resolved, so no permission
      // check, no read, no write.
      expect(surface.resolveCalls).toHaveLength(0);
      expect(surface.addMarkerCalls).toHaveLength(0);
      expect(surface.patchMarkerCalls).toHaveLength(0);
    });
  }

  it("a .gdoc path is refused with guidance that points at Google, not save_doc", async () => {
    const surface = createFakeSurface();
    const result = await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "add_comment", { ...COMMENT_ARGS, path: "refs/plan.gdoc" })
    );

    expect(result.isError).toBe(true);
    const envelope = payload(result) as { code: string; detail?: string };
    expect(envelope.code).toBe("unsupported_format");
    // A Drive reference is a pointer — rewriting it via save_doc is the wrong
    // mental model, so the refusal must steer to Google instead.
    expect(envelope.detail).toContain("Google");
    expect(envelope.detail).not.toContain("save_doc");
    expect(surface.resolveCalls).toHaveLength(0);
  });

  it("save_doc still writes a json data file — the gate is markers-only", async () => {
    const surface = createFakeSurface();
    const result = await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "save_doc", {
        workspaceId: WS_ID,
        path: "data.json",
        baseVersionId: "v-1",
        content: '{"a":1}',
      })
    );

    expect(result.isError).toBeFalsy();
    // Content validity is the store's call (it rejects unparseable JSON); the
    // tool itself must not over-block, so the write really reached the store.
    expect(surface.saveCalls).toHaveLength(1);
    expect(surface.saveCalls[0]!.body.content).toBe('{"a":1}');
  });
});
