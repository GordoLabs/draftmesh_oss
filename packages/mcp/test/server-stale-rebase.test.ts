// #587 Phase 1 (specs/mcp-long-doc-editing-design.md D2/D3): the MCP door's
// one-shot stale-base rebase for marker writes. The store here is programmed
// per test — a first 412, then whatever the retry should answer — over REAL
// document text, because the rebase planners parse content, not the
// `markers` array.

import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { Annotation, PrincipalRef } from "@draftmesh/contracts";
import type {
  AddMarkerBody,
  DocResult,
  DocStore,
  PatchMarkerBody,
  ReadResult,
} from "@draftmesh/engine/docs/doc-store";
import { computeAddMarker } from "@draftmesh/engine/docs/marker-ops";
import type { AuthorStamp } from "@draftmesh/engine/docs/author-stamp";
import { createDraftmeshMcpServer } from "../src/server.js";
import type { McpSurface } from "../src/surface.js";
import { createFakeSurface, MARKER, WS_ID, type FakeSurfaceOptions } from "./fake-surface.js";

const ALICE: AuthorStamp = {
  marker: { author: "Alice", principalId: "01ALICE", principalKind: "user" },
  commitAuthor: { name: "Alice", email: "alice@e.local" },
  usedFallback: true,
};

/** Real marker bytes, minted by the engine exactly as a store would. */
function withMarker(content: string, over: Partial<AddMarkerBody>): { content: string; id: string } {
  const body = {
    type: "comment",
    baseVersionId: "v-x",
    anchor: { quote: "", spliceByteOffset: 0 },
    payload: { text: "a note" },
    ...over,
  } as AddMarkerBody;
  const r = computeAddMarker(content, body, ALICE, "spec.md");
  if (!r.ok) throw new Error(`fixture add failed: ${r.code}`);
  return { content: r.newContent, id: r.marker.id };
}

type MarkerWrite = DocResult<{ marker: Annotation; versionId: string }>;
const STALE: MarkerWrite = { ok: false, error: { code: "precondition_failed" } };
const OK = (versionId: string): MarkerWrite => ({ ok: true, value: { marker: MARKER, versionId } });

interface Programmed {
  /** The current document: what read() answers. */
  now: { content: string; versionId: string; markers?: Annotation[] };
  /** versionId -> content readVersion answers; anything else is not_found. */
  versions: Record<string, string>;
  /** addMarker/patchMarker answers, in call order; past the end, OK("v-ok"). */
  answers?: MarkerWrite[];
}

interface ProgrammedStore {
  store: DocStore;
  addCalls: AddMarkerBody[];
  patchCalls: { markerId: string; input: PatchMarkerBody }[];
  saveCalls: number;
  decideCalls: number;
  reads: number;
  versionReads: string[];
  recordReads: number;
}

function programmedStore(p: Programmed): ProgrammedStore {
  const answers = [...(p.answers ?? [STALE])];
  const next = (): MarkerWrite => answers.shift() ?? OK("v-ok");
  const out: ProgrammedStore = {
    addCalls: [],
    patchCalls: [],
    saveCalls: 0,
    decideCalls: 0,
    reads: 0,
    versionReads: [],
    recordReads: 0,
    store: undefined as unknown as DocStore,
  };
  const read: ReadResult = {
    encoding: "text",
    path: "spec.md",
    content: p.now.content,
    markers: p.now.markers ?? [],
    degradedCount: 0,
    duplicateIdCount: 0,
    versionId: p.now.versionId,
    contentHash: "hash-now",
  };
  out.store = {
    list: async () => ({ ok: true, value: { docs: [], nextCursor: null } }),
    read: async () => {
      out.reads += 1;
      return { ok: true, value: read };
    },
    recordRead: async () => {
      out.recordReads += 1;
    },
    readVersion: async (_path, versionId) => {
      out.versionReads.push(versionId);
      const content = p.versions[versionId];
      return content === undefined
        ? { ok: false, error: { code: "not_found" } }
        : { ok: true, value: { encoding: "text", content } };
    },
    history: async () => ({ ok: true, value: { items: [], hasMore: false, nextCursor: null } }),
    queryMarkers: async () => ({ ok: true, value: { items: [] } }),
    save: async () => {
      out.saveCalls += 1;
      return { ok: false, error: { code: "precondition_failed" } };
    },
    addMarker: async (_path, input) => {
      out.addCalls.push(input);
      return next();
    },
    patchMarker: async (_path, markerId, input) => {
      out.patchCalls.push({ markerId, input });
      return next();
    },
    decideSuggestion: async () => {
      out.decideCalls += 1;
      return { ok: false, error: { code: "precondition_failed" } };
    },
    rollback: async () => {
      throw new Error("human-only");
    },
    recordApproval: async () => {
      throw new Error("human-only");
    },
    rename: async () => {
      throw new Error("human-only");
    },
  } as DocStore;
  return out;
}

function surfaceOver(store: DocStore, options: FakeSurfaceOptions = {}): McpSurface {
  return { ...createFakeSurface(options), resolveDocStore: async () => ({ ok: true, value: store }) };
}

async function call(
  surface: McpSurface,
  name: string,
  args: Record<string, unknown>
): Promise<{ result: CallToolResult; body: Record<string, unknown> }> {
  const server = createDraftmeshMcpServer(surface, { name: "draftmesh", version: "0.0.0" }, {
    declaredAgentName: "Aria",
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-harness", version: "1.2.3" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
    const first = result.content[0];
    if (first === undefined || first.type !== "text") throw new Error("expected a text block");
    return { result, body: JSON.parse(first.text) as Record<string, unknown> };
  } finally {
    await client.close();
  }
}

const BASE_DOC = "Intro.\n\nThe target sentence.\n";
const NOW_DOC = "A paragraph a person added meanwhile.\n\nIntro.\n\nThe target sentence.\n";
const QUOTE = "target sentence";

const commentArgs = (over: Record<string, unknown> = {}) => ({
  workspaceId: WS_ID,
  path: "spec.md",
  baseVersionId: "v-base",
  anchor: { quote: QUOTE, spliceByteOffset: BASE_DOC.indexOf(QUOTE) },
  text: "Tighten this.",
  ...over,
});

describe("D2: quote-anchored adds rebase once on a stale base", () => {
  it("add_comment on a stale base rebases when the quote is unique and reports rebasedFrom", async () => {
    const s = programmedStore({
      now: { content: NOW_DOC, versionId: "v-now" },
      versions: { "v-base": BASE_DOC },
      answers: [STALE, OK("v-after")],
    });
    const { result, body } = await call(surfaceOver(s.store), "add_comment", commentArgs());
    expect(result.isError).toBeFalsy();
    expect(body).toMatchObject({ versionId: "v-after", rebasedFrom: "v-base", marker: { id: "m-1" } });
    expect(s.addCalls).toHaveLength(2);
    // The internal reads are never reported as direct reads.
    expect(s.recordReads).toBe(0);
  });

  it("the retry carries the current versionId and the current occurrence index", async () => {
    const s = programmedStore({
      now: { content: NOW_DOC, versionId: "v-now" },
      versions: { "v-base": BASE_DOC },
      answers: [STALE, OK("v-after")],
    });
    await call(surfaceOver(s.store), "add_comment", commentArgs());
    const [first, retry] = s.addCalls;
    expect(first!.baseVersionId).toBe("v-base");
    expect(first!.anchor).toEqual({ quote: QUOTE, spliceByteOffset: BASE_DOC.indexOf(QUOTE) });
    expect(retry!.baseVersionId).toBe("v-now");
    expect(retry!.anchor).toEqual({ quote: QUOTE, spliceByteOffset: NOW_DOC.indexOf(QUOTE) });
    // Everything else the agent sent rides through unchanged.
    expect(retry!.payload).toEqual(first!.payload);
    expect(retry!.type).toBe("comment");
  });

  it("a quote duplicated at the base and unique now does not rebase", async () => {
    const base = "Ship it.\n\nShip it.\n";
    const now = "Ship it.\n\nWe will hold.\n";
    const s = programmedStore({
      now: { content: now, versionId: "v-now" },
      versions: { "v-base": base },
    });
    const { result, body } = await call(
      surfaceOver(s.store),
      "add_comment",
      commentArgs({ anchor: { quote: "Ship it" } })
    );
    expect(result.isError).toBe(true);
    expect(s.addCalls).toHaveLength(1);
    expect(body).toMatchObject({
      code: "precondition_failed",
      detail: "anchor_not_unique: the quote occurs 2 times at your base or now",
    });
  });

  it("a duplicated quote stays precondition_failed with anchor_not_unique and the count", async () => {
    const now = `${NOW_DOC}\nAnd again: the target sentence.\nOnce more, target sentence.\n`;
    const s = programmedStore({
      now: { content: now, versionId: "v-now" },
      versions: { "v-base": BASE_DOC },
    });
    const { result, body } = await call(surfaceOver(s.store), "add_comment", commentArgs());
    expect(result.isError).toBe(true);
    expect(s.addCalls).toHaveLength(1);
    expect(body.code).toBe("precondition_failed");
    expect(body.detail).toBe("anchor_not_unique: the quote occurs 3 times at your base or now");
    expect(body.message).toContain("lengthen anchor.quote");
    expect(body.message).not.toContain("Recover by calling read_doc again");
  });

  it("a quote gone from the current version answers the original 412", async () => {
    const s = programmedStore({
      now: { content: "Rewritten entirely.\n", versionId: "v-now" },
      versions: { "v-base": BASE_DOC },
    });
    const { body } = await call(surfaceOver(s.store), "add_comment", commentArgs());
    expect(s.addCalls).toHaveLength(1);
    expect(body).toMatchObject({ code: "precondition_failed" });
    expect(body.detail).toBeUndefined();
    expect(body.message).toContain("Recover by calling read_doc again");
  });

  it("rebase retries once and returns a second 412 untouched", async () => {
    const s = programmedStore({
      now: { content: NOW_DOC, versionId: "v-now" },
      versions: { "v-base": BASE_DOC },
      answers: [STALE, STALE, OK("never")],
    });
    const { result, body } = await call(surfaceOver(s.store), "add_comment", commentArgs());
    expect(result.isError).toBe(true);
    expect(s.addCalls).toHaveLength(2);
    expect(body).toMatchObject({ code: "precondition_failed" });
    expect(body.detail).toBeUndefined();
    expect(body.rebasedFrom).toBeUndefined();
    expect(body.message).toContain("Recover by calling read_doc again");
  });

  it("does not retry when the 412 came against the current version", async () => {
    const s = programmedStore({
      now: { content: BASE_DOC, versionId: "v-base" },
      versions: { "v-base": BASE_DOC },
    });
    await call(surfaceOver(s.store), "add_comment", commentArgs());
    expect(s.addCalls).toHaveLength(1);
    expect(s.versionReads).toEqual([]);
  });

  it("an unreadable base version returns the original 412", async () => {
    const s = programmedStore({
      now: { content: NOW_DOC, versionId: "v-now" },
      versions: {},
    });
    const { body } = await call(surfaceOver(s.store), "add_comment", commentArgs());
    expect(s.addCalls).toHaveLength(1);
    expect(s.versionReads).toEqual(["v-base"]);
    expect(body).toMatchObject({ code: "precondition_failed" });
    expect(body.detail).toBeUndefined();
  });

  it("ask_question and suggest_edit rebase like add_comment", async () => {
    for (const [tool, args] of [
      ["ask_question", { ...commentArgs(), text: undefined, prompt: "Is this right?" }],
      ["suggest_edit", { ...commentArgs(), text: undefined, op: "replace", replacement: "goal sentence" }],
    ] as const) {
      const s = programmedStore({
        now: { content: NOW_DOC, versionId: "v-now" },
        versions: { "v-base": BASE_DOC },
        answers: [STALE, OK("v-after")],
      });
      const clean = Object.fromEntries(Object.entries(args).filter(([, v]) => v !== undefined));
      const { result, body } = await call(surfaceOver(s.store), tool, clean);
      expect(result.isError, tool).toBeFalsy();
      expect(body, tool).toMatchObject({ versionId: "v-after", rebasedFrom: "v-base" });
      expect(s.addCalls, tool).toHaveLength(2);
      expect(s.addCalls[1]!.baseVersionId, tool).toBe("v-now");
      expect(s.addCalls[1]!.anchor.spliceByteOffset, tool).toBe(NOW_DOC.indexOf(QUOTE));
    }
  });

  it("request_sign_off, decide_suggestion and save_doc never rebase", async () => {
    const programmed = (): ProgrammedStore =>
      programmedStore({
        now: { content: NOW_DOC, versionId: "v-now" },
        versions: { "v-base": BASE_DOC },
        answers: [STALE, OK("never")],
      });

    const sign = programmed();
    const signed = await call(surfaceOver(sign.store), "request_sign_off", {
      workspaceId: WS_ID,
      path: "spec.md",
      baseVersionId: "v-base",
      assignedTo: { name: "Priya", principalId: "p-priya" },
    });
    expect(signed.body).toMatchObject({ code: "precondition_failed" });
    expect(sign.addCalls).toHaveLength(1);

    const decide = programmed();
    const decided = await call(surfaceOver(decide.store, { supportsDecide: {} }), "decide_suggestion", {
      workspaceId: WS_ID,
      path: "spec.md",
      baseVersionId: "v-base",
      markerId: "m-1",
      action: "accept",
    });
    expect(decided.body).toMatchObject({ code: "precondition_failed" });
    expect(decide.decideCalls).toBe(1);

    const save = programmed();
    const saved = await call(surfaceOver(save.store), "save_doc", {
      workspaceId: WS_ID,
      path: "spec.md",
      baseVersionId: "v-base",
      content: NOW_DOC,
    });
    expect(saved.body).toMatchObject({ code: "precondition_failed" });
    expect(save.saveCalls).toBe(1);

    for (const s of [sign, decide, save]) expect(s.versionReads).toEqual([]);
  });
});

describe("D3: patch-by-id rebases once when the target is provably unmoved", () => {
  const replyArgs = (markerId: string) => ({
    workspaceId: WS_ID,
    path: "spec.md",
    baseVersionId: "v-base",
    markerId,
    text: "Agreed.",
  });

  it("reply_to_marker rebases only when its envelope is unchanged", async () => {
    const { content: base, id } = withMarker("# Title\n\nFirst para.\n\nSecond para.\n", {
      anchor: { quote: "First para", spliceByteOffset: 0 },
    });
    const edited = base.replace("Second para.", "Second para, edited by someone else.");
    const s = programmedStore({
      now: { content: edited, versionId: "v-now" },
      versions: { "v-base": base },
      answers: [STALE, OK("v-after")],
    });
    const { result, body } = await call(surfaceOver(s.store), "reply_to_marker", replyArgs(id));
    expect(result.isError).toBeFalsy();
    expect(body).toMatchObject({ versionId: "v-after", rebasedFrom: "v-base" });
    expect(s.patchCalls).toHaveLength(2);
    expect(s.patchCalls[1]!.input.baseVersionId).toBe("v-now");
    expect(s.patchCalls[1]!.input.addReply).toEqual(s.patchCalls[0]!.input.addReply);

    // Someone changed the marker itself (its status, here): strict.
    const resolvedNow = edited.replace('"status":"open"', '"status":"resolved"');
    expect(resolvedNow).not.toBe(edited);
    const changed = programmedStore({
      now: { content: resolvedNow, versionId: "v-now" },
      versions: { "v-base": base },
      answers: [STALE, OK("never")],
    });
    const refused = await call(surfaceOver(changed.store), "reply_to_marker", replyArgs(id));
    expect(refused.body).toMatchObject({ code: "precondition_failed" });
    expect(refused.body.rebasedFrom).toBeUndefined();
    expect(changed.patchCalls).toHaveLength(1);
  });

  it("reply_to_marker safely rebases when a duplicate of its quote was added after it", async () => {
    const { content: base, id } = withMarker("Ship it.\n\nOther text.\n", {
      anchor: { quote: "Ship it", spliceByteOffset: 0 },
    });
    const s = programmedStore({
      now: { content: `${base}\nShip it.\n`, versionId: "v-now" },
      versions: { "v-base": base },
      answers: [STALE, OK("v-after")],
    });
    const { result, body } = await call(surfaceOver(s.store), "reply_to_marker", replyArgs(id));
    expect(result.isError).toBeFalsy();
    expect(body).toMatchObject({ versionId: "v-after", rebasedFrom: "v-base" });
    expect(s.patchCalls).toHaveLength(2);
    expect(s.patchCalls[1]!.input.baseVersionId).toBe("v-now");
  });

  it("R1-1: the same quote ordinal in a different section safely retries in place", async () => {
    // Quote in sections A, B, Z; the comment trails B. Meanwhile A was removed
    // and C added. The old remove/re-anchor PATCH would move the envelope to C;
    // an in-place PATCH leaves every current byte outside that envelope alone.
    const plain = ["A", "B", "Z"].map((n) => `## ${n}\n\nSame line.\n`).join("\n");
    const { content: base, id } = withMarker(plain, {
      anchor: { quote: "Same line.", spliceByteOffset: plain.indexOf("## B") + 7 },
    });
    const at = base.indexOf("<!--");
    const head = base.slice(0, at);
    const now = `${head.slice(head.indexOf("## B"))}${base.slice(at)}\n## C\n\nSame line.\n`;
    const s = programmedStore({
      now: { content: now, versionId: "v-now" },
      versions: { "v-base": base },
      answers: [STALE, OK("v-after")],
    });
    const { result, body } = await call(surfaceOver(s.store), "reply_to_marker", replyArgs(id));
    expect(result.isError).toBeFalsy();
    expect(body).toMatchObject({ versionId: "v-after", rebasedFrom: "v-base" });
    expect(s.patchCalls).toHaveLength(2);
    expect(s.patchCalls[1]!.input.baseVersionId).toBe("v-now");
  });

  it("reply_to_marker rebases when a duplicate of its quote was added BEFORE its passage", async () => {
    const { content: base, id } = withMarker("Intro.\n\nShip it.\n\nOther text.\n", {
      anchor: { quote: "Ship it", spliceByteOffset: 8 },
    });
    const s = programmedStore({
      now: { content: `Ship it early, says a new first paragraph.\n\n${base}`, versionId: "v-now" },
      versions: { "v-base": base },
      answers: [STALE, OK("v-after")],
    });
    const { result, body } = await call(surfaceOver(s.store), "reply_to_marker", replyArgs(id));
    expect(result.isError).toBeFalsy();
    expect(body).toMatchObject({ versionId: "v-after", rebasedFrom: "v-base" });
    expect(s.patchCalls).toHaveLength(2);
  });

  it("answer_question and set_marker_status rebase like reply_to_marker", async () => {
    const { content: base, id } = withMarker("# Q\n\nWhich database?\n\nNotes.\n", {
      type: "question",
      anchor: { quote: "Which database?", spliceByteOffset: 0 },
      payload: { prompt: "Postgres or SQLite?" },
    } as Partial<AddMarkerBody>);
    const edited = base.replace("Notes.", "Notes, expanded.");
    for (const [tool, args] of [
      ["answer_question", { ...replyArgs(id), text: "Postgres." }],
      ["set_marker_status", { workspaceId: WS_ID, path: "spec.md", baseVersionId: "v-base", markerId: id, status: "resolved" }],
    ] as const) {
      const s = programmedStore({
        now: { content: edited, versionId: "v-now" },
        versions: { "v-base": base },
        answers: [STALE, OK("v-after")],
      });
      const { result, body } = await call(surfaceOver(s.store), tool, args);
      expect(result.isError, tool).toBeFalsy();
      expect(body, tool).toMatchObject({ versionId: "v-after", rebasedFrom: "v-base" });
      expect(s.patchCalls[1]!.input.baseVersionId, tool).toBe("v-now");
    }
  });

  it("set_marker_status on an approval_request never rebases", async () => {
    const assignee: PrincipalRef = { principalId: "01BOB", name: "Bob" };
    const { content: base, id } = withMarker("Plan body.\n", {
      type: "approval_request",
      payload: {},
      assignedTo: assignee,
    } as Partial<AddMarkerBody>);
    const s = programmedStore({
      now: { content: base.replace("Plan body.", "Plan body, revised."), versionId: "v-now" },
      versions: { "v-base": base },
      answers: [STALE, OK("never")],
    });
    const { body } = await call(surfaceOver(s.store), "set_marker_status", {
      workspaceId: WS_ID,
      path: "spec.md",
      baseVersionId: "v-base",
      markerId: id,
      status: "resolved",
    });
    expect(body).toMatchObject({ code: "precondition_failed" });
    expect(s.patchCalls).toHaveLength(1);
  });
});
