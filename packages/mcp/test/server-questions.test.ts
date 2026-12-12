// Questions over MCP (spec question-markers-design D1/D2/D4): the `ask_question`
// verb, `answer_question`'s answer-AND-close patch, and `find_questions`' one-call
// "what does this document still need decided?".
//
// The adapter is under test, not the engine: the detector is the real
// `detectEmbeddedQuestions` (find_questions is composed over it exactly as the
// /v1 route is), but every store call goes through the fake surface.

import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Annotation } from "@draftmesh/contracts";
import type { DocStore, ReadResult } from "@draftmesh/engine/docs/doc-store";
import {
  createDraftmeshMcpServer,
  MCP_READ_TOOL_NAMES,
  MCP_TOOL_NAMES,
  MCP_WRITE_TOOL_NAMES,
} from "../src/server.js";
import type { McpServerOptions } from "../src/server.js";
import type { McpSurface } from "../src/surface.js";
import { createFakeSurface, WS_ID, type FakeSurface } from "./fake-surface.js";

const DECLARED = "Aria — research agent";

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

function payload(result: CallToolResult): unknown {
  const first = result.content[0];
  if (first === undefined || first.type !== "text") throw new Error("expected a text block");
  return JSON.parse(first.text);
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>
): Promise<CallToolResult> {
  return (await client.callTool({ name, arguments: args })) as CallToolResult;
}

const ASK_ARGS = {
  workspaceId: WS_ID,
  path: "spec.md",
  baseVersionId: "v-1",
  anchor: { quote: "the daemon ships first" },
  prompt: "Do we ship the daemon before the web app?",
};

// ---------------------------------------------------------------------------
// ask_question (D1)
// ---------------------------------------------------------------------------

describe("ask_question", () => {
  it("is a write tool, and find_questions a read tool", () => {
    expect(MCP_WRITE_TOOL_NAMES).toContain("ask_question");
    expect(MCP_READ_TOOL_NAMES).toContain("find_questions");
  });

  it("posts a question marker with the prompt, at comment scope", async () => {
    const surface = createFakeSurface();
    const result = await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "ask_question", ASK_ARGS)
    );

    expect(result.isError).toBeFalsy();
    expect(surface.addMarkerCalls).toHaveLength(1);
    const { path, input } = surface.addMarkerCalls[0]!;
    expect(path).toBe("spec.md");
    expect(input.type).toBe("question");
    expect(input.baseVersionId).toBe("v-1");
    expect(input.payload).toEqual({ prompt: "Do we ship the daemon before the web app?" });
    expect(input.anchor).toEqual({ quote: "the daemon ships first", spliceByteOffset: 0 });
    // Attributed as an agent through the supplied-author wire fields.
    expect(input.author).toBe(DECLARED);
    expect(input.principalKind).toBe("agent");
    // Asking is scoped exactly as commenting is (MARKER_POST_SCOPE.question).
    expect(surface.resolveCalls).toEqual([
      { workspaceId: WS_ID, ctx: { docPath: "spec.md", docOp: "marker_comment" } },
    ]);
    // No assignee and no mentions keys at all when none were given.
    expect("assignedTo" in input).toBe(false);
    expect("mentions" in input).toBe(false);
  });

  it("carries choices as payload.options, trimmed and de-duplicated", async () => {
    const surface = createFakeSurface();
    await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "ask_question", {
        ...ASK_ARGS,
        options: ["Daemon first", "  Web first  ", "Daemon first", "   "],
      })
    );
    expect(surface.addMarkerCalls[0]!.input.payload).toEqual({
      prompt: "Do we ship the daemon before the web app?",
      options: ["Daemon first", "Web first"],
    });
  });

  it("carries assignedTo and mentions, resolved through the same path as request_sign_off", async () => {
    const surface = createFakeSurface({
      mentionables: { roster: { people: [{ name: "Priya", principalId: "p-priya" }] } },
    });
    const result = await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "ask_question", {
        ...ASK_ARGS,
        assignedTo: { name: "Priya" },
        mentions: [{ name: "Docs Guild", groupId: "grp-docs" }],
      })
    );

    expect(result.isError).toBeFalsy();
    const { input } = surface.addMarkerCalls[0]!;
    // The roster stamped the id onto a name-only addressee.
    expect(input.assignedTo).toEqual({ name: "Priya", principalId: "p-priya" });
    // Mentions are unaffected by the assignee sharing the resolution pass.
    expect(input.mentions).toEqual([{ name: "Docs Guild", groupId: "grp-docs" }]);
    expect(payload(result)).not.toHaveProperty("unresolvedMentions");
  });

  it("records an unresolved assignee rather than refusing the ask", async () => {
    // No roster wired — the shipped posture on every door today.
    const surface = createFakeSurface();
    const result = await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "ask_question", { ...ASK_ARGS, assignedTo: { name: "Priya" } })
    );

    expect(result.isError).toBeFalsy();
    // Written, and addressed to the bare name.
    expect(surface.addMarkerCalls[0]!.input.assignedTo).toEqual({ name: "Priya" });
    const body = payload(result) as { unresolvedMentions?: { name: string }[] };
    expect(body.unresolvedMentions?.map((m) => m.name)).toEqual(["Priya"]);
  });

  it("keeps mentions aligned when the ASSIGNEE is the unresolved one", async () => {
    // The assignee and the mentions share ONE resolution pass and are split
    // back apart by index, so this is the case that catches a mis-split: an
    // unresolved name at position 0 must not shift the mentions that follow
    // it. (`resolveRefs` is total — it pushes the original ref through when it
    // cannot match — and this test is what pins that contract from here.)
    const surface = createFakeSurface({
      mentionables: {
        roster: {
          people: [
            { name: "Priya", principalId: "p-priya" },
            { name: "Elena", principalId: "p-elena" },
          ],
        },
      },
    });
    const result = await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "ask_question", {
        ...ASK_ARGS,
        assignedTo: { name: "Nobody At All" },
        mentions: [{ name: "Priya" }, { name: "Elena" }],
      })
    );

    expect(result.isError).toBeFalsy();
    const { input } = surface.addMarkerCalls[0]!;
    expect(input.assignedTo).toEqual({ name: "Nobody At All" });
    // BOTH mentions land, with their ids — neither dropped nor shifted.
    expect(input.mentions).toEqual([
      { name: "Priya", principalId: "p-priya" },
      { name: "Elena", principalId: "p-elena" },
    ]);
    const body = payload(result) as { unresolvedMentions?: { name: string }[] };
    expect(body.unresolvedMentions?.map((m) => m.name)).toEqual(["Nobody At All"]);
  });

  it("stores the prompt exactly as written, as computeAddMarker does", async () => {
    // The trim is the emptiness test, not a rewrite: `ask_question` must write
    // the same bytes a raw POST of the same ask would.
    const surface = createFakeSurface();
    const result = await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "ask_question", { ...ASK_ARGS, prompt: "  Ship the daemon first?  " })
    );

    expect(result.isError).toBeFalsy();
    expect(surface.addMarkerCalls[0]!.input.payload).toEqual({
      prompt: "  Ship the daemon first?  ",
    });
  });

  it("refuses an empty prompt as bad_request, before any store call", async () => {
    const surface = createFakeSurface();
    const result = await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "ask_question", { ...ASK_ARGS, prompt: "   " })
    );

    expect(result.isError).toBe(true);
    expect((payload(result) as { code: string }).code).toBe("bad_request");
    expect(surface.resolveCalls).toHaveLength(0);
    expect(surface.addMarkerCalls).toHaveLength(0);
  });

  it("refuses more than eight choices as bad_request", async () => {
    const surface = createFakeSurface();
    const nine = Array.from({ length: 9 }, (_, i) => `Choice ${i + 1}`);
    const result = await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "ask_question", { ...ASK_ARGS, options: nine })
    );

    expect(result.isError).toBe(true);
    const envelope = payload(result) as { code: string; detail?: string };
    expect(envelope.code).toBe("bad_request");
    expect(envelope.detail).toContain("8");
    expect(surface.addMarkerCalls).toHaveLength(0);
  });

  it("refuses a choice longer than 120 characters", async () => {
    const surface = createFakeSurface();
    const result = await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "ask_question", { ...ASK_ARGS, options: ["x".repeat(121)] })
    );
    expect(result.isError).toBe(true);
    expect((payload(result) as { code: string }).code).toBe("bad_request");
    expect(surface.addMarkerCalls).toHaveLength(0);
  });

  it("refuses a .json path with unsupported_format, like every marker write", async () => {
    const surface = createFakeSurface();
    const result = await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "ask_question", { ...ASK_ARGS, path: "data.json" })
    );
    expect(result.isError).toBe(true);
    const envelope = payload(result) as { code: string; detail?: string };
    expect(envelope.code).toBe("unsupported_format");
    expect(envelope.detail).toContain("save_doc");
    expect(surface.resolveCalls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// answer_question (D2): answering RESOLVES, in one patch.
// ---------------------------------------------------------------------------

describe("answer_question resolves in the same write (D2)", () => {
  const ANSWER_ARGS = {
    workspaceId: WS_ID,
    path: "spec.md",
    baseVersionId: "v-1",
    markerId: "m-q1",
    text: "Daemon first.",
  };

  it("sends addReply AND status:resolved in ONE patch body", async () => {
    const surface = createFakeSurface();
    await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "answer_question", ANSWER_ARGS)
    );
    expect(surface.patchMarkerCalls).toHaveLength(1);
    const { markerId, input } = surface.patchMarkerCalls[0]!;
    expect(markerId).toBe("m-q1");
    expect(input.status).toBe("resolved");
    expect(input.addReply).toEqual({
      text: "Daemon first.",
      author: DECLARED,
      principalKind: "agent",
      principalId: "agent-aria-research-agent",
    });
  });

  it("#1173: because adds a line after the choice label, in the same one patch", async () => {
    const surface = createFakeSurface();
    await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "answer_question", { ...ANSWER_ARGS, text: "Slips — new date below", because: "  Dec 1 " })
    );
    expect(surface.patchMarkerCalls).toHaveLength(1);
    const { input } = surface.patchMarkerCalls[0]!;
    expect(input.status).toBe("resolved");
    expect(input.addReply?.text).toBe("Slips — new date below\n\nDec 1");
  });

  it("#1173: a blank because leaves the answer text unchanged", async () => {
    const surface = createFakeSurface();
    await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "answer_question", { ...ANSWER_ARGS, because: "   " })
    );
    expect(surface.patchMarkerCalls[0]!.input.addReply?.text).toBe("Daemon first.");
  });

  it("#1173: the schema offers an optional because, and the instructions say how to use it", async () => {
    const { tools, instructions } = await withClient(createFakeSurface(), {}, async (client) => ({
      tools: (await client.listTools()).tools,
      instructions: client.getInstructions(),
    }));
    const answer = tools.find((tool) => tool.name === "answer_question");
    expect(answer?.inputSchema.properties).toHaveProperty("because");
    expect(answer?.inputSchema.required ?? []).not.toContain("because");
    expect(instructions).toContain("Use an offered choice's label as the answer text; put a short reason in because.");
  });

  it("reply_to_marker still leaves the question open", async () => {
    const surface = createFakeSurface();
    await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "reply_to_marker", { ...ANSWER_ARGS, text: "What about guests?" })
    );
    expect(surface.patchMarkerCalls[0]!.input.status).toBeUndefined();
  });

  it("says so in its description and the instructions, and no longer says a question stays open", async () => {
    // Epic #383 phase 2 trimmed descriptions to the 300-character budget; the
    // answer-vs-reply contract now lives in one sentence of the instructions.
    const { tools, instructions } = await withClient(createFakeSurface(), {}, async (client) => ({
      tools: (await client.listTools()).tools,
      instructions: client.getInstructions(),
    }));
    const answer = tools.find((tool) => tool.name === "answer_question");
    expect(answer?.description).toContain("Answer and close");
    expect(answer?.description).not.toContain("stays open until");
    expect(answer?.description).toContain("set_marker_status");
    const reply = tools.find((tool) => tool.name === "reply_to_marker");
    expect(reply?.description).toContain("a question stays open");
    expect(instructions).toContain("answer_question closes them, while reply_to_marker leaves them open");
  });
});

// ---------------------------------------------------------------------------
// find_questions (D4)
// ---------------------------------------------------------------------------

const DOC = [
  "# Daemon plan",
  "",
  "The daemon ships first. That is settled.",
  "",
  "## Open questions",
  "",
  "- Do we charge per seat or per workspace?",
  "- Who owns the migration ledger?",
  "",
  "## FAQ",
  "",
  "### Is it offline-first?",
  "",
  "Yes.",
  "",
  "```sh",
  "grep '?' file.md",
  "```",
  "",
].join("\n");

const TRACKED: Annotation = {
  id: "m-q1",
  type: "question",
  status: "open",
  author: "Maya",
  anchor: "Who owns the migration ledger?",
  replies: [],
  payload: { prompt: "Who owns the migration ledger?" },
  spliceByteOffset: 0,
};

const ANSWERED: Annotation = {
  id: "m-q2",
  type: "question",
  status: "resolved",
  author: "Maya",
  anchor: "The daemon ships first.",
  replies: [{ author: "Priya", text: "Yes." }],
  payload: { prompt: "Really first?" },
  spliceByteOffset: 0,
};

const A_COMMENT: Annotation = {
  id: "m-c1",
  type: "comment",
  status: "open",
  author: "Maya",
  replies: [],
  payload: { text: "nit" },
  spliceByteOffset: 0,
};

const DOC_READ: ReadResult = {
  encoding: "text",
  path: "spec.md",
  content: DOC,
  markers: [TRACKED, ANSWERED, A_COMMENT],
  degradedCount: 0,
  duplicateIdCount: 0,
  versionId: "v-9",
  contentHash: "hash-9",
};

/** A fake surface whose store answers ONE fixture read — markers included. */
function surfaceReading(read: ReadResult): FakeSurface {
  const base = createFakeSurface();
  return {
    ...base,
    resolveDocStore: async (workspaceId, ctx) => {
      const resolved = await base.resolveDocStore(workspaceId, ctx);
      if (!resolved.ok) return resolved;
      const store: DocStore = {
        ...resolved.value,
        read: async () => ({ ok: true, value: read }),
      };
      return { ok: true, value: store };
    },
  };
}

describe("find_questions", () => {
  it("resolves the store at READ tier, like read_doc", async () => {
    const surface = surfaceReading(DOC_READ);
    await withClient(surface, {}, (client) =>
      call(client, "find_questions", { workspaceId: WS_ID, path: "spec.md" })
    );
    expect(surface.resolveCalls).toEqual([
      { workspaceId: WS_ID, ctx: { docPath: "spec.md", docOp: "read" } },
    ]);
  });

  it("returns the route's shape plus the open question markers themselves", async () => {
    const surface = surfaceReading(DOC_READ);
    const result = await withClient(surface, {}, (client) =>
      call(client, "find_questions", { workspaceId: WS_ID, path: "spec.md" })
    );

    expect(result.isError).toBeFalsy();
    const body = payload(result) as {
      versionId: string;
      contentHash: string;
      open: number;
      resolved: number;
      truncated: boolean;
      candidates: { text: string; quote: string; spliceByteOffset: number }[];
      openQuestions: { id: string; type: string; status: string }[];
    };
    expect(body.versionId).toBe("v-9");
    expect(body.contentHash).toBe("hash-9");
    // Counts and openQuestions come from one array, so they agree: one open
    // question, one resolved, and the comment counts as neither.
    expect(body.open).toBe(1);
    expect(body.resolved).toBe(1);
    expect(body.openQuestions.map((m) => m.id)).toEqual(["m-q1"]);
    expect(body.truncated).toBe(false);
    expect(Array.isArray(body.candidates)).toBe(true);
  });

  it("finds untracked prose questions and skips the one already tracked", async () => {
    const surface = surfaceReading(DOC_READ);
    const result = await withClient(surface, {}, (client) =>
      call(client, "find_questions", { workspaceId: WS_ID, path: "spec.md" })
    );
    const { candidates } = payload(result) as {
      candidates: { text: string; quote: string; spliceByteOffset: number }[];
    };
    const texts = candidates.map((c) => c.text);
    // The Open-questions bullet nobody has tracked.
    expect(texts.some((t) => t.includes("charge per seat"))).toBe(true);
    // Tracked once is tracked (D3): the marker's anchor is not re-offered.
    expect(texts.some((t) => t.includes("migration ledger"))).toBe(false);
    // Every candidate's quote must actually sit at its offset in the ORIGINAL
    // content (markers included), or ask_question could not anchor on it.
    // `spliceByteOffset` is the END of the quote — the whole marker stack's
    // convention, see question-detect.ts's header.
    for (const candidate of candidates) {
      expect(
        DOC.slice(candidate.spliceByteOffset - candidate.quote.length, candidate.spliceByteOffset)
      ).toBe(candidate.quote);
    }
  });

  it("answers zero counts and no candidates for a document that carries no markers", async () => {
    const surface = surfaceReading({ ...DOC_READ, path: "data.json" });
    const result = await withClient(surface, {}, (client) =>
      call(client, "find_questions", { workspaceId: WS_ID, path: "data.json" })
    );
    // A zero answer, never a refusal: "no open questions" is true and useful.
    expect(result.isError).toBeFalsy();
    expect(payload(result)).toMatchObject({
      open: 0,
      resolved: 0,
      candidates: [],
      truncated: false,
      openQuestions: [],
    });
  });

  it("tells the agent how to track a candidate", async () => {
    const { tools, instructions } = await withClient(createFakeSurface(), {}, async (client) => ({
      tools: (await client.listTools()).tools,
      instructions: client.getInstructions(),
    }));
    const find = tools.find((tool) => tool.name === "find_questions");
    expect(find?.description).toContain("ask_question");
    expect(find?.description).toContain("anchor");
    // How to pass the anchor on moved to the instructions with the #383 trim.
    expect(instructions).toContain("spliceByteOffset");
    const ask = tools.find((tool) => tool.name === "ask_question");
    expect(ask?.description).toContain("tracked question");
    // The steering sentence the spec asks for — questions go through
    // ask_question, not add_comment — is in the instructions since the trim.
    expect(instructions).toContain("Ask questions with ask_question");
  });
});

// ---------------------------------------------------------------------------
// answer_question's TYPE GATE (D2 scopes "answering resolves" to QUESTIONS).
//
// This door resolves. Before the gate it resolved whatever `markerId` named,
// so an agent could close somebody's comment thread — and, the sharp case,
// CANCEL an open approval_request, which is a sign-off obligation dropped with
// no approval record and no trace on the sign-off surface. Not hypothetical:
// `preflightMarkerAssignment` mints an `answer_question` task for a marker of
// ANY type assigned to an agent. Its instructions are type-neutral now
// (`agent-trigger-service.ts`, and `agent-008-trigger-service.integration`
// pins that), but the task KIND is still the single enum value that path has,
// so an agent reading the kind still arrives here holding a comment.
// ---------------------------------------------------------------------------

const A_REQUEST: Annotation = {
  id: "m-r1",
  type: "approval_request",
  status: "open",
  author: "Maya",
  replies: [],
  payload: { note: "please sign off", contentHash: "hash-9" },
  spliceByteOffset: 0,
} as unknown as Annotation;

const A_SUGGESTION: Annotation = {
  id: "m-s1",
  type: "suggestion",
  status: "open",
  author: "Maya",
  replies: [],
  payload: { op: "replace", replacement: "the daemon ships second" },
  spliceByteOffset: 0,
} as unknown as Annotation;

describe("answer_question refuses a marker that is not a question", () => {
  const args = (markerId: string) => ({
    workspaceId: WS_ID,
    path: "spec.md",
    baseVersionId: "v-9",
    markerId,
    text: "Daemon first.",
  });

  const MIXED_READ: ReadResult = {
    encoding: "text",
    path: "spec.md",
    content: DOC,
    markers: [TRACKED, A_COMMENT, A_REQUEST, A_SUGGESTION],
    degradedCount: 0,
    duplicateIdCount: 0,
    versionId: "v-9",
    contentHash: "hash-9",
  };

  async function answering(markerId: string) {
    const surface = surfaceReading(MIXED_READ);
    const result = await withClient(surface, { declaredAgentName: DECLARED }, (client) =>
      call(client, "answer_question", args(markerId))
    );
    return { surface, result };
  }

  it("does NOT cancel an open approval_request", async () => {
    const { surface, result } = await answering("m-r1");
    expect(result.isError).toBe(true);
    const envelope = payload(result) as { code: string; detail?: string };
    expect(envelope.code).toBe("bad_request");
    expect(envelope.detail).toContain("approval_request");
    expect(envelope.detail).toContain("reply_to_marker");
    // The whole point: NOTHING was written, so the sign-off obligation stands.
    expect(surface.patchMarkerCalls).toEqual([]);
  });

  it("does not resolve a comment or a suggestion either", async () => {
    for (const id of ["m-c1", "m-s1"]) {
      const { surface, result } = await answering(id);
      expect(result.isError).toBe(true);
      expect((payload(result) as { code: string }).code).toBe("bad_request");
      expect(surface.patchMarkerCalls).toEqual([]);
    }
  });

  it("still answers a real question, resolving it", async () => {
    const { surface, result } = await answering("m-q1");
    expect(result.isError).toBeFalsy();
    expect(surface.patchMarkerCalls).toHaveLength(1);
    expect(surface.patchMarkerCalls[0]!.input.status).toBe("resolved");
  });

  it("leaves a marker it cannot find to patchMarker's own not-found", async () => {
    // The store owns that error for this route; answering it here would report
    // `bad_request` for a marker that simply is not there.
    const { surface, result } = await answering("m-nope");
    expect(result.isError).toBeFalsy();
    expect(surface.patchMarkerCalls).toHaveLength(1);
  });

  it("says so in its description", async () => {
    const tools = await withClient(createFakeSurface(), {}, async (client) =>
      (await client.listTools()).tools
    );
    const answer = tools.find((tool) => tool.name === "answer_question");
    expect(answer?.description).toContain("a question marker");
  });
});

describe("tools/list", () => {
  it("advertises both new tools on an ordinary door", async () => {
    const names = await withClient(createFakeSurface(), {}, async (client) =>
      (await client.listTools()).tools.map((tool) => tool.name)
    );
    expect(names).toContain("ask_question");
    expect(names).toContain("find_questions");
    expect(names.sort()).toEqual([...MCP_TOOL_NAMES].sort());
  });
});
