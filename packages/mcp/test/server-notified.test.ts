// `notified: […]` on the MCP door's marker writes (issue #1167, plan D8): the
// roster people who will see a write in DraftMesh. Agents, the actor, groups
// and name-only refs are never listed; the field is absent on a door with no
// roster and when the roster read fails, and `[]` when nobody could be reached.

import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { AddMarkerBody, DocStore, PatchMarkerBody } from "@draftmesh/engine/docs/doc-store";
import { createDraftmeshMcpServer } from "../src/server.js";
import { NOTIFIED_NOTE, notifiedCandidates } from "../src/notified.js";
import type { McpSurface } from "../src/surface.js";
import { createFakeSurface, MARKER, WS_ID, type FakeSurfaceOptions } from "./fake-surface.js";

const ACTOR = { name: "Gauge", principalId: "agent-gauge" };

const ROSTER = {
  people: [
    { name: "Raj Mehta", principalId: "p-raj" },
    { name: "Dana Ives", principalId: "p-dana" },
  ],
  agents: [{ name: "Aria", principalId: "p-aria" }, ACTOR],
};

/**
 * The fake store answers every marker write with one fixed MARKER; these tests
 * need the marker the write would really produce, so the store is wrapped to
 * echo the body back the way a real store stamps it.
 */
function surfaceWith(
  options: FakeSurfaceOptions,
  rootMarker: Record<string, unknown> = { ...MARKER, replies: [] }
): McpSurface & { mentionablesCalls: string[] } {
  const fake = createFakeSurface(options);
  return {
    ...fake,
    resolveDocStore: async (workspaceId, ctx) => {
      const resolved = await fake.resolveDocStore(workspaceId, ctx);
      if (!resolved.ok) return resolved;
      const inner = resolved.value;
      const store: DocStore = {
        ...inner,
        addMarker: async (path, input: AddMarkerBody, principal) => {
          const written = await inner.addMarker(path, input, principal);
          if (!written.ok) return written;
          const marker = {
            ...MARKER,
            type: input.type,
            author: input.author ?? null,
            ...(input.principalId !== undefined ? { principalId: input.principalId } : {}),
            ...(input.mentions !== undefined ? { mentions: input.mentions } : {}),
            ...(input.assignedTo !== undefined ? { assignedTo: input.assignedTo } : {}),
            replies: [],
          } as unknown as typeof written.value.marker;
          return { ok: true, value: { ...written.value, marker } };
        },
        patchMarker: async (path, markerId, input: PatchMarkerBody, principal) => {
          const written = await inner.patchMarker(path, markerId, input, principal);
          if (!written.ok) return written;
          const replies = [
            ...((rootMarker.replies as unknown[] | undefined) ?? []),
            ...(input.addReply !== undefined ? [input.addReply] : []),
          ];
          const marker = { ...rootMarker, replies } as unknown as typeof written.value.marker;
          return { ok: true, value: { ...written.value, marker } };
        },
      };
      return { ok: true, value: store };
    },
  };
}

async function call(
  surface: McpSurface,
  name: string,
  args: Record<string, unknown>
): Promise<CallToolResult> {
  const server = createDraftmeshMcpServer(
    surface,
    { name: "draftmesh", version: "0.0.0" },
    { agentIdentity: ACTOR }
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-harness", version: "1.2.3" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    return (await client.callTool({ name, arguments: args })) as CallToolResult;
  } finally {
    await client.close();
  }
}

function payload(result: CallToolResult): Record<string, unknown> {
  const first = result.content[0];
  if (first === undefined || first.type !== "text") throw new Error("expected a text block");
  return JSON.parse(first.text) as Record<string, unknown>;
}

const BASE = { workspaceId: WS_ID, path: "spec.md", baseVersionId: "v-1" };
const COMMENT_ARGS = { ...BASE, anchor: { quote: "Spec" }, text: "Looks incomplete." };
const PERSON_THREAD = { ...MARKER, author: "Dana Ives", principalId: "p-dana", replies: [] };

describe("notified on marker writes (issue #1167)", () => {
  it("add_comment mentioning a roster person by principalId lists them as mentioned, with the note", async () => {
    const surface = surfaceWith({ mentionables: { roster: ROSTER } });
    const result = await call(surface, "add_comment", {
      ...COMMENT_ARGS,
      mentions: [{ name: "Raj", principalId: "p-raj" }],
    });

    expect(result.isError).toBeFalsy();
    const body = payload(result);
    expect(body.notified).toEqual([{ name: "Raj Mehta", principalId: "p-raj", as: "mentioned" }]);
    expect(body.notifiedNote).toBe(NOTIFIED_NOTE);
  });

  it("ask_question assigned to a person who is also mentioned yields one entry, as assignee", async () => {
    const surface = surfaceWith({ mentionables: { roster: ROSTER } });
    const result = await call(surface, "ask_question", {
      ...BASE,
      anchor: { quote: "Spec" },
      prompt: "Ship it?",
      assignedTo: { name: "Dana", principalId: "p-dana" },
      mentions: [{ name: "Dana", principalId: "p-dana" }],
    });

    expect(result.isError).toBeFalsy();
    expect(payload(result).notified).toEqual([
      { name: "Dana Ives", principalId: "p-dana", as: "assignee" },
    ]);
  });

  it("a principal outside roster.people and an agent principal are excluded", async () => {
    const surface = surfaceWith({ mentionables: { roster: ROSTER } });
    const result = await call(surface, "add_comment", {
      ...COMMENT_ARGS,
      mentions: [
        { name: "Stranger", principalId: "p-nobody" },
        { name: "Aria", principalId: "p-aria" },
        { name: "Raj", principalId: "p-raj" },
      ],
    });

    expect(payload(result).notified).toEqual([
      { name: "Raj Mehta", principalId: "p-raj", as: "mentioned" },
    ]);
  });

  it("suggest_edit and request_sign_off report their mention / addressee", async () => {
    const suggest = await call(surfaceWith({ mentionables: { roster: ROSTER } }), "suggest_edit", {
      ...BASE,
      anchor: { quote: "Spec" },
      op: "replace",
      replacement: "Plan",
      mentions: [{ name: "Raj", principalId: "p-raj" }],
    });
    expect(payload(suggest).notified).toEqual([
      { name: "Raj Mehta", principalId: "p-raj", as: "mentioned" },
    ]);

    const surface = surfaceWith({ mentionables: { roster: ROSTER } });
    const signOff = await call(surface, "request_sign_off", {
      ...BASE,
      assignedTo: { name: "Dana" },
    });
    expect(payload(signOff).notified).toEqual([
      { name: "Dana Ives", principalId: "p-dana", as: "assignee" },
    ]);
    // The addressee check and `notified` share one roster read.
    expect(surface.mentionablesCalls).toEqual([WS_ID]);
  });

  it("reply_to_marker on a person's thread lists the root author; on the actor's own thread, []", async () => {
    const onDana = await call(
      surfaceWith({ mentionables: { roster: ROSTER } }, PERSON_THREAD),
      "reply_to_marker",
      { ...BASE, markerId: "m-1", text: "Done." }
    );
    expect(payload(onDana).notified).toEqual([
      { name: "Dana Ives", principalId: "p-dana", as: "thread_author" },
    ]);

    const own = await call(
      surfaceWith(
        { mentionables: { roster: ROSTER } },
        { ...MARKER, author: ACTOR.name, principalId: ACTOR.principalId, replies: [] }
      ),
      "reply_to_marker",
      { ...BASE, markerId: "m-1", text: "Following up." }
    );
    const body = payload(own);
    expect(body.notified).toEqual([]);
    expect(body.notifiedNote).toBe(NOTIFIED_NOTE);
  });

  it("reply_to_marker: a mention in the reply outranks the same person's thread authorship", async () => {
    const result = await call(
      surfaceWith({ mentionables: { roster: ROSTER } }, PERSON_THREAD),
      "reply_to_marker",
      {
        ...BASE,
        markerId: "m-1",
        text: "See this.",
        mentions: [
          { name: "Dana", principalId: "p-dana" },
          { name: "Raj", principalId: "p-raj" },
        ],
      }
    );
    expect(payload(result).notified).toEqual([
      { name: "Dana Ives", principalId: "p-dana", as: "mentioned" },
      { name: "Raj Mehta", principalId: "p-raj", as: "mentioned" },
    ]);
  });

  it("answer_question lists the asker as thread_author", async () => {
    const result = await call(
      surfaceWith(
        { mentionables: { roster: ROSTER } },
        { ...PERSON_THREAD, type: "question", payload: { prompt: "Ship it?" } }
      ),
      "answer_question",
      { ...BASE, markerId: "m-1", text: "Yes." }
    );
    expect(result.isError).toBeFalsy();
    expect(payload(result).notified).toEqual([
      { name: "Dana Ives", principalId: "p-dana", as: "thread_author" },
    ]);
  });

  // The claim mirrors the web inbox partition: only people a row will appear
  // for (#1167 C2/C4).
  const replyMentioningRaj = {
    ...BASE,
    markerId: "m-1",
    text: "See this.",
    mentions: [{ name: "Raj", principalId: "p-raj" }],
  };

  it("reply_to_marker on an open suggestion: the mention, never the suggester (no replied lane)", async () => {
    const result = await call(
      surfaceWith(
        { mentionables: { roster: ROSTER } },
        { ...PERSON_THREAD, type: "suggestion", payload: { op: "replace", replacement: "Plan" } }
      ),
      "reply_to_marker",
      replyMentioningRaj
    );
    expect(result.isError).toBeFalsy();
    expect(payload(result).notified).toEqual([
      { name: "Raj Mehta", principalId: "p-raj", as: "mentioned" },
    ]);
  });

  it("reply_to_marker on a sign-off request lists nobody: the approval lane admits only its assignee", async () => {
    const result = await call(
      surfaceWith(
        { mentionables: { roster: ROSTER } },
        {
          ...PERSON_THREAD,
          type: "approval_request",
          assignedTo: { name: "Raj Mehta", principalId: "p-raj" },
          payload: { contentHash: "sha256:abc" },
        }
      ),
      "reply_to_marker",
      { ...replyMentioningRaj, mentions: [{ name: "Dana", principalId: "p-dana" }] }
    );
    expect(result.isError).toBeFalsy();
    const body = payload(result);
    expect(body.notified).toEqual([]);
    expect(body.notifiedNote).toBe(NOTIFIED_NOTE);
  });

  it("reply_to_marker on a resolved comment lists nobody: the sweep reads open markers", async () => {
    const result = await call(
      surfaceWith({ mentionables: { roster: ROSTER } }, { ...PERSON_THREAD, status: "resolved" }),
      "reply_to_marker",
      replyMentioningRaj
    );
    expect(result.isError).toBeFalsy();
    expect(payload(result).notified).toEqual([]);
  });

  it("reply_to_marker on a resolved question: the asker (the answered row), not the mention", async () => {
    const result = await call(
      surfaceWith(
        { mentionables: { roster: ROSTER } },
        { ...PERSON_THREAD, type: "question", status: "resolved", payload: { prompt: "Ship it?" } }
      ),
      "reply_to_marker",
      replyMentioningRaj
    );
    expect(result.isError).toBeFalsy();
    expect(payload(result).notified).toEqual([
      { name: "Dana Ives", principalId: "p-dana", as: "thread_author" },
    ]);
  });

  it("request_sign_off lists its addressee only, never a mention", () => {
    expect(
      notifiedCandidates({
        tool: "add",
        written: {
          marker: {
            type: "approval_request",
            status: "open",
            assignedTo: { name: "Dana Ives", principalId: "p-dana" },
            mentions: [{ name: "Raj Mehta", principalId: "p-raj" }],
          },
        },
      })
    ).toEqual([{ name: "Dana Ives", principalId: "p-dana", as: "assignee" }]);
  });

  it("a surface without mentionables adds no notified field", async () => {
    const result = await call(surfaceWith({}), "add_comment", {
      ...COMMENT_ARGS,
      mentions: [{ name: "Raj", principalId: "p-raj" }],
    });
    expect(result.isError).toBeFalsy();
    const body = payload(result);
    expect(body).not.toHaveProperty("notified");
    expect(body).not.toHaveProperty("notifiedNote");
  });

  it("a roster read that throws omits the field and the write still succeeds", async () => {
    const surface = surfaceWith({ mentionables: { throws: true } });
    const result = await call(surface, "add_comment", {
      ...COMMENT_ARGS,
      mentions: [{ name: "Raj", principalId: "p-raj" }],
    });
    expect(result.isError).toBeFalsy();
    const body = payload(result);
    expect(body).not.toHaveProperty("notified");
    expect(body.versionId).toBe("v-2");
  });

  it("a name-only mention stays in unresolvedMentions only; a group mention is in neither", async () => {
    const surface = surfaceWith({ mentionables: { roster: ROSTER } });
    const result = await call(surface, "add_comment", {
      ...COMMENT_ARGS,
      mentions: [{ name: "Nobody" }, { name: "Legal", groupId: "g-legal" }],
    });
    const body = payload(result);
    expect(body.unresolvedMentions).toEqual([{ name: "Nobody" }]);
    expect(body.notified).toEqual([]);
  });

  it("never decorates an error result", async () => {
    const surface = surfaceWith({
      mentionables: { roster: ROSTER },
      patchMarkerError: { ok: false, error: { code: "forbidden", reason: "not_addressee" } },
    });
    const result = await call(surface, "reply_to_marker", {
      ...BASE,
      markerId: "m-1",
      text: "Done.",
    });
    expect(result.isError).toBe(true);
    const first = result.content[0];
    expect(first?.type === "text" ? first.text : "").not.toContain("notified");
  });
});
