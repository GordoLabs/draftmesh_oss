// ---------------------------------------------------------------------------
// Issue #280 — a `forbidden` names what applied.
//
// The gate that refuses (the cloud choke-point) is exercised end-to-end in
// test/daemon/agent-005-grant-enforcement.integration.test.ts. Pinned here is
// the adapter's half: the structured fields a DocError carries — `capability`
// (held), `required` (needed), `reason` — reach the agent verbatim in the tool
// envelope, the shared message keeps its first sentence and gains the one
// re-plan hint the gate cannot phrase (it does not know the tool names), and a
// bare `forbidden` renders exactly as it always has. Both tool arms (read and
// write) and the resource arm are covered, since each builds its envelope on
// its own.
// ---------------------------------------------------------------------------

import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { STATIC_MESSAGES } from "@draftmesh/contracts";
import type { DocResult, DocStore } from "@draftmesh/engine/docs/doc-store";
import { createDraftmeshMcpServer, workspaceMapResourceUri } from "../src/server.js";
import type { McpSurface } from "../src/surface.js";
import { createFakeSurface, WS_ID } from "./fake-surface.js";

type Refusal = DocResult<DocStore> & { ok: false };

const CEILING: Refusal = {
  ok: false,
  error: { code: "forbidden", reason: "agent_enumeration_ceiling", capability: "suggest" },
};

const TOO_LOW: Refusal = {
  ok: false,
  error: { code: "forbidden", reason: "capability_too_low", capability: "suggest", required: "edit" },
};

const BARE: Refusal = { ok: false, error: { code: "forbidden" } };

async function withClient<T>(surface: McpSurface, fn: (client: Client) => Promise<T>): Promise<T> {
  const server = createDraftmeshMcpServer(surface, { name: "draftmesh", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-harness", version: "0.0.0" });
  client.onerror = () => {};
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

async function envelopeOf(
  surface: McpSurface,
  name: string,
  args: Record<string, unknown>
): Promise<Record<string, unknown>> {
  return withClient(surface, async (client) => {
    const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
    expect(result.isError).toBe(true);
    const first = result.content[0];
    if (first === undefined || first.type !== "text") throw new Error("expected a text block");
    return JSON.parse(first.text) as Record<string, unknown>;
  });
}

describe("a forbidden names what applied (issue #280)", () => {
  it("carries the enumeration ceiling — held capability, reason, no required — on every workspace-grained tool", async () => {
    const surface = createFakeSurface({ resolveError: CEILING });
    for (const [name, args] of [
      ["list_docs", { workspaceId: WS_ID }],
      ["read_workspace_map", { workspaceId: WS_ID }],
      ["query_markers", { workspaceId: WS_ID }],
      ["search_docs", { workspaceId: WS_ID, query: "fox", mode: "text" }],
    ] as const) {
      const envelope = await envelopeOf(surface, name, { ...args });
      expect(envelope, name).toMatchObject({
        code: "forbidden",
        action: "forbidden",
        retryable: false,
        reason: "agent_enumeration_ceiling",
        capability: "suggest",
      });
      // Nothing lifts the ceiling, so nothing is named as lifting it.
      expect(envelope, name).not.toHaveProperty("required");
      // The shared sentence stays first; the re-plan is appended after it.
      expect(envelope["message"], name).toMatch(
        new RegExp(`^${STATIC_MESSAGES.forbidden}\\. This credential holds \`suggest\` across this workspace`)
      );
      expect(envelope["message"], name).toContain("read_doc or describe_doc with its path");
    }
  });

  it("carries held and required on a capability shortfall, through the write arm's envelope", async () => {
    const surface = createFakeSurface({ resolveError: TOO_LOW });
    const envelope = await envelopeOf(surface, "save_doc", {
      workspaceId: WS_ID,
      path: "spec.md",
      content: "# Spec\n",
      baseVersionId: "v-1",
    });
    expect(envelope).toMatchObject({
      code: "forbidden",
      action: "forbidden",
      retryable: false,
      reason: "capability_too_low",
      capability: "suggest",
      required: "edit",
    });
    expect(envelope["message"]).toBe(
      `${STATIC_MESSAGES.forbidden}. This credential holds \`suggest\` on this document; this call needs \`edit\`.`
    );
  });

  it("names the Reviewer seat and the one move on a reviewer_seat_ceiling save (issue #428)", async () => {
    const surface = createFakeSurface({
      resolveError: {
        ok: false,
        error: { code: "forbidden", reason: "reviewer_seat_ceiling", capability: "suggest", required: "edit" },
      },
    });
    const envelope = await envelopeOf(surface, "save_doc", {
      workspaceId: WS_ID,
      path: "spec.md",
      content: "# Spec\n",
      baseVersionId: "v-1",
    });
    expect(envelope).toMatchObject({
      code: "forbidden",
      action: "forbidden",
      retryable: false,
      reason: "reviewer_seat_ceiling",
      capability: "suggest",
      required: "edit",
    });
    const message = String(envelope["message"]);
    expect(message.startsWith(STATIC_MESSAGES.forbidden)).toBe(true);
    expect(message).toContain(
      "This account holds a Reviewer seat: it can comment, suggest, approve and sign off, but not edit — ask an admin to upgrade the seat"
    );
    // Not the capability_too_low re-plan: no grant request lifts a seat ceiling.
    expect(message).not.toContain("this call needs");
  });

  it("names the held grant and the missing decide flag when the store seam refuses decide_suggestion", async () => {
    // The choke-point admits an `edit` grant to marker_decide; it is the
    // agent-scoped store seam (apps/server agent-scoped-doc-store.ts) that
    // refuses when the owner never set `allow_decide` — with the reason and
    // the held rung, and no `required`, because no rung lifts an owner-set
    // flag. Pinned here: the adapter carries that refusal through the write
    // arm and phrases the one move the agent has.
    const surface = createFakeSurface({
      supportsDecide: {
        error: {
          ok: false,
          error: { code: "forbidden", reason: "decide_not_granted", capability: "edit" },
        },
      },
    });
    const envelope = await envelopeOf(surface, "decide_suggestion", {
      workspaceId: WS_ID,
      path: "spec.md",
      baseVersionId: "v-1",
      markerId: "m-1",
      action: "accept",
    });
    expect(envelope).toMatchObject({
      code: "forbidden",
      action: "forbidden",
      retryable: false,
      reason: "decide_not_granted",
      capability: "edit",
    });
    expect(envelope).not.toHaveProperty("required");
    expect(envelope["message"]).toMatch(
      new RegExp(`^${STATIC_MESSAGES.forbidden}\\. This credential holds \`edit\` on this document, but`)
    );
    expect(envelope["message"]).toContain("has not granted it decide");
    expect(envelope["message"]).toContain("reply_to_marker");
  });

  it("a capability refusal on decide_suggestion names BOTH requirements up front (issue #449)", async () => {
    // The choke-point rates marker_decide at `edit` and answers a `suggest`
    // grant with capability_too_low / required:"edit" — only half of it. The
    // owner's decide flag is the other half; naming only the rung sent an
    // agent to ask for edit, be refused again as decide_not_granted, and only
    // then learn about the flag.
    const cases = [
      [undefined, "decide permission (allow_decide)"],
      ["user-opt-in", "Agents connected to my account may accept and reject suggestions as me"],
      ["workspace-switch", "Agents may accept and reject suggestions"],
    ] as const;
    for (const [authority, second] of cases) {
      const base = createFakeSurface({ resolveError: TOO_LOW, supportsDecide: {} });
      const surface: McpSurface =
        authority === undefined ? base : { ...base, decideSuggestionGrantedBy: authority };
      const envelope = await envelopeOf(surface, "decide_suggestion", {
        workspaceId: WS_ID,
        path: "spec.md",
        baseVersionId: "v-1",
        markerId: "m-1",
        action: "reject",
      });
      // The gate's structured fields are untouched...
      expect(envelope, String(authority)).toMatchObject({
        code: "forbidden",
        reason: "capability_too_low",
        capability: "suggest",
        required: "edit",
      });
      // ...and both the detail and the message name the rung AND the flag.
      const detail = String(envelope["detail"]);
      expect(detail, String(authority)).toContain("`edit`");
      expect(detail, String(authority)).toContain(second);
      const message = String(envelope["message"]);
      expect(message.startsWith(STATIC_MESSAGES.forbidden)).toBe(true);
      expect(message).toContain("this call needs `edit`");
      expect(message).toContain(second);
      expect(message).toContain("reply_to_marker");
    }
  });

  it("leaves the capability_too_low envelope of every OTHER write tool as it was (issue #449)", async () => {
    const surface = createFakeSurface({ resolveError: TOO_LOW, supportsDecide: {} });
    const envelope = await envelopeOf(surface, "add_comment", {
      workspaceId: WS_ID,
      path: "spec.md",
      baseVersionId: "v-1",
      anchor: { quote: "fox" },
      text: "hi",
    });
    expect(envelope).not.toHaveProperty("detail");
    expect(String(envelope["message"])).not.toContain("allow_decide");
  });

  it("names the person's own account setting when the connector door refuses decide (#310)", async () => {
    // The OAuth-on-behalf connector acts at the person's OWN ceiling, so
    // there is no grant to ask an owner for and no rung to climb: the seam
    // (apps/server agent-scoped-doc-store.ts, wrapped by the cloud resolver)
    // refuses with `connector_decide_not_enabled` and no `required`. Pinned
    // here: the adapter carries that reason through the write arm's envelope
    // and phrases the one move the agent has.
    const surface = createFakeSurface({
      supportsDecide: {
        error: {
          ok: false,
          error: { code: "forbidden", reason: "connector_decide_not_enabled" },
        },
      },
    });
    const envelope = await envelopeOf(surface, "decide_suggestion", {
      workspaceId: WS_ID,
      path: "spec.md",
      baseVersionId: "v-1",
      markerId: "m-1",
      action: "accept",
    });
    expect(envelope).toMatchObject({
      code: "forbidden",
      action: "forbidden",
      retryable: false,
      reason: "connector_decide_not_enabled",
    });
    // No ladder and no held rung to report — the person already has the
    // ceiling; what is missing is their consent.
    expect(envelope).not.toHaveProperty("required");
    expect(envelope).not.toHaveProperty("capability");
    const message = String(envelope["message"]);
    expect(message.startsWith(STATIC_MESSAGES.forbidden)).toBe(true);
    expect(message).toContain(
      "**Agents connected to my account may accept and reject suggestions as me**"
    );
    expect(message).toContain("Settings");
    expect(message).toContain("reply_to_marker");
    // It must NOT send the model off to ask an owner for a grant that does
    // not exist on this door, nor imply a capability shortfall.
    expect(message).not.toContain("ask the owner");
    expect(message).not.toContain("this call needs");
  });

  it("names the addressee on a close-right refusal, on both closing tools (issue #290)", async () => {
    // The gate is the pinned store (apps/server path-pinned-doc-store.ts): a
    // marker ADDRESSED to someone else is theirs to close, so a below-`edit`
    // credential's `status: "resolved"` is refused before it reaches the
    // engine. Pinned here is the adapter's half — the fields ride out
    // verbatim, and the message names the one move the gate cannot phrase.
    //
    // answer_question pre-reads the doc to refuse non-question markers; the
    // default fake read carries NO markers, so the target is not found and the
    // call falls through to patchMarker on purpose (see "A marker we cannot
    // FIND falls through" in server.ts).
    const surface = createFakeSurface({
      patchMarkerError: {
        ok: false,
        error: {
          code: "forbidden",
          reason: "not_addressee",
          capability: "suggest",
          required: "edit",
        },
      },
    });
    for (const [name, args] of [
      [
        "set_marker_status",
        {
          workspaceId: WS_ID,
          path: "spec.md",
          baseVersionId: "v-1",
          markerId: "m-1",
          status: "resolved",
        },
      ],
      [
        "answer_question",
        {
          workspaceId: WS_ID,
          path: "spec.md",
          baseVersionId: "v-1",
          markerId: "m-1",
          text: "Yes.",
        },
      ],
    ] as const) {
      const envelope = await envelopeOf(surface, name, { ...args });
      expect(envelope, name).toMatchObject({
        code: "forbidden",
        action: "forbidden",
        retryable: false,
        reason: "not_addressee",
        capability: "suggest",
        required: "edit",
      });
      expect(envelope["message"], name).toMatch(
        new RegExp(
          `^${STATIC_MESSAGES.forbidden}\\. This credential holds \`suggest\` on this document, and this marker is addressed to someone else`
        )
      );
      expect(envelope["message"], name).toContain("reply_to_marker");
    }
  });

  it("renders a bare forbidden exactly as before — no fields, no hint", async () => {
    const surface = createFakeSurface({ resolveError: BARE });
    const envelope = await envelopeOf(surface, "read_doc", { workspaceId: WS_ID, path: "spec.md" });
    expect(envelope).toEqual({
      code: "forbidden",
      action: "forbidden",
      message: STATIC_MESSAGES.forbidden,
      retryable: false,
    });
  });

  it("carries the same fields in a resource read's JSON-RPC error data", async () => {
    const surface = createFakeSurface({ resolveError: CEILING });
    await withClient(surface, async (client) => {
      try {
        await client.readResource({ uri: workspaceMapResourceUri(WS_ID) });
      } catch (err: unknown) {
        expect(err).toBeInstanceOf(McpError);
        const data = (err as McpError).data as Record<string, unknown>;
        expect(data).toMatchObject({
          code: "forbidden",
          reason: "agent_enumeration_ceiling",
          capability: "suggest",
        });
        expect((err as McpError).message).toContain("no agent grant lists a workspace");
        return;
      }
      throw new Error("expected the read to be refused");
    });
  });
});
