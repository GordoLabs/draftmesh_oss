// @vitest-environment node
//
// Unit tests for createMarkerOpStore (marker-op-store.ts).
// All tests run in a node environment — no DOM required.

import { describe, expect, it, vi } from "vitest";
import {
  createMarkerOpStore,
  parseMarkerOpBody,
  parseDecisionOpBody,
  markerOpPath,
  markerPatchPath,
  spanKindForQuote,
  quoteSpansProseAndTable,
  markerOpStateForDoc,
} from "../src/workspaces/marker-op-store";
import { submitSuggestion } from "../src/editor/anchor-hints";
import type { MarkerOpState, MarkerOpStore } from "../src/workspaces/marker-op-store";
import {
  marker,
  markerAddResponse,
  markerPatchResponse,
  decisionResponse,
  suggestionOrphanedResponse,
  staleResponse,
  badRequestResponse,
  baseRequiredResponse,
  notFoundResponse,
} from "./helpers";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const WS = "ws-1";
const PATH = "plan.md";
const BASE = "V0";

function makeRequest(resp: Response | (() => Response)) {
  return vi.fn(async (_path: string, _init?: RequestInit): Promise<Response> => {
    return typeof resp === "function" ? resp() : resp;
  });
}

function makeRequestFn(handler: (path: string, init?: RequestInit) => Promise<Response>) {
  return vi.fn(handler);
}

// ---------------------------------------------------------------------------
// parseMarkerOpBody
// ---------------------------------------------------------------------------

describe("parseMarkerOpBody", () => {
  it("accepts a well-formed body", () => {
    const m = marker();
    const result = parseMarkerOpBody({ marker: m, versionId: "V1" });
    expect(result).not.toBeNull();
    expect(result?.versionId).toBe("V1");
    expect(result?.marker.id).toBe(m.id);
  });

  it("rejects when versionId is missing", () => {
    const m = marker();
    expect(parseMarkerOpBody({ marker: m })).toBeNull();
  });

  it("rejects when marker is missing", () => {
    expect(parseMarkerOpBody({ versionId: "V1" })).toBeNull();
  });

  it("rejects when marker is malformed (missing required field)", () => {
    expect(parseMarkerOpBody({ marker: { id: "c-1" }, versionId: "V1" })).toBeNull();
  });

  it("rejects when body is not an object", () => {
    expect(parseMarkerOpBody(null)).toBeNull();
    expect(parseMarkerOpBody("string")).toBeNull();
    expect(parseMarkerOpBody(42)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

describe("markerOpPath / markerPatchPath", () => {
  it("builds the correct POST path", () => {
    expect(markerOpPath("ws-1", "plan.md")).toBe(
      "/v1/workspaces/ws-1/docs/plan.md/markers"
    );
  });

  it("encodes special chars in ws", () => {
    expect(markerOpPath("ws one", "plan.md")).toBe(
      "/v1/workspaces/ws%20one/docs/plan.md/markers"
    );
  });

  it("builds the correct PATCH path", () => {
    expect(markerPatchPath("ws-1", "plan.md", "c-01abc")).toBe(
      "/v1/workspaces/ws-1/docs/plan.md/markers/c-01abc"
    );
  });

  it("encodes special chars in markerId", () => {
    expect(markerPatchPath("ws-1", "plan.md", "c/tricky")).toBe(
      "/v1/workspaces/ws-1/docs/plan.md/markers/c%2Ftricky"
    );
  });
});

// ---------------------------------------------------------------------------
// add: POST body shape
// ---------------------------------------------------------------------------

describe("submit add", () => {
  it("POSTs with correct body: baseVersionId, type, anchor, payload", async () => {
    const m = marker({ id: "c-new" });
    const request = makeRequestFn(async (_path, init) => {
      const body = JSON.parse((init?.body as string) ?? "{}") as Record<string, unknown>;
      expect(body["baseVersionId"]).toBe(BASE);
      expect(body["type"]).toBe("comment");
      expect((body["anchor"] as Record<string, unknown>)["quote"]).toBe("ship by Q3");
      expect((body["anchor"] as Record<string, unknown>)["spliceByteOffset"]).toBe(42);
      expect((body["payload"] as Record<string, unknown>)["text"]).toBe("can we pull to Q2?");
      return markerAddResponse(m, "V1");
    });

    const store = createMarkerOpStore({ request });
    await store.submit(WS, PATH, {
      kind: "add",
      anchor: { quote: "ship by Q3", spliceByteOffset: 42 },
      text: "can we pull to Q2?",
    }, BASE);

    expect(request).toHaveBeenCalledTimes(1);
    const firstCall = request.mock.calls[0];
    expect(firstCall).toBeDefined();
    if (!firstCall) return;
    const [calledPath, calledInit] = firstCall;
    expect(calledPath).toContain("/markers");
    expect((calledInit as RequestInit).method).toBe("POST");
  });

  it("200 transitions to succeeded with returned versionId", async () => {
    const m = marker({ id: "c-new" });
    const store = createMarkerOpStore({
      request: makeRequest(markerAddResponse(m, "V1")),
    });

    await store.submit(WS, PATH, {
      kind: "add",
      anchor: { quote: "hello", spliceByteOffset: 0 },
      text: "my comment",
    }, BASE);

    const s = store.getState();
    expect(s.status).toBe("succeeded");
    if (s.status !== "succeeded") return;
    expect(s.versionId).toBe("V1");
  });
});

// ---------------------------------------------------------------------------
// addSuggestion: POST body shape — Phase 2b insert payload
// ---------------------------------------------------------------------------

describe("submit addSuggestion", () => {
  it("insert payload POSTs a body whose payload is exactly {op:'insert', replacement} (no text key when note absent), anchor forwarded verbatim", async () => {
    const m = marker({ id: "s-new", type: "suggestion", payload: { op: "insert", replacement: "XYZ" } });
    const request = makeRequestFn(async (_path, init) => {
      const body = JSON.parse((init?.body as string) ?? "{}") as Record<string, unknown>;
      expect(body["baseVersionId"]).toBe(BASE);
      expect(body["type"]).toBe("suggestion");
      expect((body["anchor"] as Record<string, unknown>)["quote"]).toBe("ship by Q3");
      expect((body["anchor"] as Record<string, unknown>)["spliceByteOffset"]).toBe(42);
      expect(body["payload"]).toEqual({ op: "insert", replacement: "XYZ" });
      return markerAddResponse(m, "V1");
    });

    const store = createMarkerOpStore({ request });
    await store.submit(WS, PATH, {
      kind: "addSuggestion",
      anchor: { quote: "ship by Q3", spliceByteOffset: 42 },
      payload: { op: "insert", replacement: "XYZ" },
    }, BASE);

    expect(request).toHaveBeenCalledTimes(1);
    const s = store.getState();
    expect(s.status).toBe("succeeded");
    if (s.status !== "succeeded") return;
    expect(s.versionId).toBe("V1");
  });

  it("replace payload still POSTs {op:'replace', replacement} unchanged (zero behavior change)", async () => {
    const m = marker({ id: "s-r", type: "suggestion", payload: { op: "replace", replacement: "Q2" } });
    const request = makeRequestFn(async (_path, init) => {
      const body = JSON.parse((init?.body as string) ?? "{}") as Record<string, unknown>;
      expect(body["payload"]).toEqual({ op: "replace", replacement: "Q2" });
      return markerAddResponse(m, "V1");
    });
    const store = createMarkerOpStore({ request });
    await store.submit(WS, PATH, {
      kind: "addSuggestion",
      anchor: { quote: "ship by Q3", spliceByteOffset: 42 },
      payload: { op: "replace", replacement: "Q2" },
    }, BASE);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("delete payload still POSTs {op:'delete'} with no replacement key (zero behavior change)", async () => {
    const m = marker({ id: "s-d", type: "suggestion", payload: { op: "delete" } });
    const request = makeRequestFn(async (_path, init) => {
      const body = JSON.parse((init?.body as string) ?? "{}") as Record<string, unknown>;
      expect(body["payload"]).toEqual({ op: "delete" });
      return markerAddResponse(m, "V1");
    });
    const store = createMarkerOpStore({ request });
    await store.submit(WS, PATH, {
      kind: "addSuggestion",
      anchor: { quote: "ship by Q3", spliceByteOffset: 42 },
      payload: { op: "delete" },
    }, BASE);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("412 staleness path for an insert op behaves identically to the replace/delete 412 case: op preserved, stale envelope", async () => {
    const store = createMarkerOpStore({ request: makeRequest(staleResponse()) });
    const op = {
      kind: "addSuggestion" as const,
      anchor: { quote: "ship by Q3", spliceByteOffset: 42 },
      payload: { op: "insert" as const, replacement: "XYZ" },
    };
    await store.submit(WS, PATH, op, BASE);

    const s = store.getState();
    expect(s.status).toBe("stale");
    if (s.status !== "stale") return;
    expect(s.op).toEqual(op);
    expect(s.failure.kind).toBe("envelope");
    if (s.failure.kind === "envelope") {
      expect(s.failure.envelope.code).toBe("precondition_failed");
    }
  });
});

// ---------------------------------------------------------------------------
// addSuggestion origin:"typeover" — telemetry source tag (Phase 2b)
// ---------------------------------------------------------------------------

describe("addSuggestion origin telemetry", () => {
  it("origin:'typeover' success event carries source:'typeover'", async () => {
    const telemetryEvents: Array<{ event: string; tags: Record<string, unknown> }> = [];
    const m = marker({ id: "s-1", type: "suggestion", payload: { op: "insert", replacement: "XYZ" } });
    const store = createMarkerOpStore({
      request: makeRequest(markerAddResponse(m, "V1")),
      telemetry: {
        emit(event, tags) {
          telemetryEvents.push({ event, tags: tags as Record<string, unknown> });
        },
      },
    });

    await store.submit(WS, PATH, {
      kind: "addSuggestion",
      anchor: { quote: "ship by Q3", spliceByteOffset: 42 },
      payload: { op: "insert", replacement: "XYZ" },
      origin: "typeover",
    }, BASE);

    const attemptEvent = telemetryEvents.find(
      (e) => e.event === "web.marker.addSuggestion" && e.tags["event"] === "attempt"
    );
    const successEvent = telemetryEvents.find(
      (e) => e.event === "web.marker.addSuggestion" && e.tags["event"] === "success"
    );
    expect(attemptEvent).toBeDefined();
    expect(attemptEvent?.tags["source"]).toBe("typeover");
    expect(successEvent).toBeDefined();
    expect(successEvent?.tags["source"]).toBe("typeover");
  });

  it("absent origin (popup composer) — attempt/success tags carry no source key", async () => {
    const telemetryEvents: Array<{ event: string; tags: Record<string, unknown> }> = [];
    const m = marker({ id: "s-2", type: "suggestion", payload: { op: "replace", replacement: "XYZ" } });
    const store = createMarkerOpStore({
      request: makeRequest(markerAddResponse(m, "V1")),
      telemetry: {
        emit(event, tags) {
          telemetryEvents.push({ event, tags: tags as Record<string, unknown> });
        },
      },
    });

    await store.submit(WS, PATH, {
      kind: "addSuggestion",
      anchor: { quote: "ship by Q3", spliceByteOffset: 42 },
      payload: { op: "replace", replacement: "XYZ" },
    }, BASE);

    const attemptEvent = telemetryEvents.find(
      (e) => e.event === "web.marker.addSuggestion" && e.tags["event"] === "attempt"
    );
    const successEvent = telemetryEvents.find(
      (e) => e.event === "web.marker.addSuggestion" && e.tags["event"] === "success"
    );
    expect(attemptEvent).toBeDefined();
    expect(Object.prototype.hasOwnProperty.call(attemptEvent?.tags, "source")).toBe(false);
    expect(successEvent).toBeDefined();
    expect(Object.prototype.hasOwnProperty.call(successEvent?.tags, "source")).toBe(false);
  });

  it("origin:'typeover' with a 412 stale response still carries source on the stale event", async () => {
    const telemetryEvents: Array<{ event: string; tags: Record<string, unknown> }> = [];
    const store = createMarkerOpStore({
      request: makeRequest(staleResponse()),
      telemetry: {
        emit(event, tags) {
          telemetryEvents.push({ event, tags: tags as Record<string, unknown> });
        },
      },
    });

    await store.submit(WS, PATH, {
      kind: "addSuggestion",
      anchor: { quote: "ship by Q3", spliceByteOffset: 42 },
      payload: { op: "insert", replacement: "XYZ" },
      origin: "typeover",
    }, BASE);

    const staleEvent = telemetryEvents.find(
      (e) => e.event === "web.marker.addSuggestion" && e.tags["event"] === "stale"
    );
    expect(staleEvent).toBeDefined();
    expect(staleEvent?.tags["source"]).toBe("typeover");
  });
});

// ---------------------------------------------------------------------------
// anchor-hints.submitSuggestion — insert payload + typeover origin
// (Phase 2b; moved out of annotation-controller.ts by #1462 U6.3. This lives
// here per the exported helper, mirroring submitComment's op-shape assertions.)
// ---------------------------------------------------------------------------

describe("submitSuggestion (anchor-hints) — insert payload + origin", () => {
  it("builds an addSuggestion op with insert payload and origin:'typeover'", async () => {
    const submit = vi.fn().mockResolvedValue(undefined);
    const store = { submit } as unknown as MarkerOpStore;
    await submitSuggestion(
      store,
      "w",
      "p.md",
      { quote: "word", spliceByteOffset: 2 },
      { op: "insert", replacement: "XYZ" },
      "",
      "V3",
      [],
      "typeover"
    );
    expect(submit).toHaveBeenCalledWith(
      "w",
      "p.md",
      {
        kind: "addSuggestion",
        anchor: { quote: "word", spliceByteOffset: 2 },
        payload: { op: "insert", replacement: "XYZ" },
        note: "",
        mentions: [],
        origin: "typeover",
      },
      "V3"
    );
  });

  it("omits the origin key entirely when not supplied (existing popup composer callers unaffected)", async () => {
    const submit = vi.fn().mockResolvedValue(undefined);
    const store = { submit } as unknown as MarkerOpStore;
    await submitSuggestion(
      store,
      "w",
      "p.md",
      { quote: "word", spliceByteOffset: 2 },
      { op: "replace", replacement: "XYZ" },
      "note",
      "V3"
    );
    expect(submit).toHaveBeenCalledTimes(1);
    const call = submit.mock.calls[0];
    expect(call).toBeDefined();
    if (!call) return;
    const op = call[2] as Record<string, unknown>;
    expect("origin" in op).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// reply: PATCH body shape
// ---------------------------------------------------------------------------

describe("submit reply", () => {
  it("PATCHes {baseVersionId, addReply:{text}} to .../markers/{id}", async () => {
    const m = marker({ id: "c-1", replies: [{ author: null, text: "Q2 infeasible" }] });
    const request = makeRequestFn(async (path, init) => {
      expect(path).toContain("/markers/c-1");
      const body = JSON.parse((init?.body as string) ?? "{}") as Record<string, unknown>;
      expect(body["baseVersionId"]).toBe(BASE);
      expect((body["addReply"] as Record<string, unknown>)["text"]).toBe("Q2 infeasible");
      expect(body["status"]).toBeUndefined();
      return markerPatchResponse(m, "V2");
    });

    const store = createMarkerOpStore({ request });
    await store.submit(WS, PATH, {
      kind: "reply",
      markerId: "c-1",
      text: "Q2 infeasible",
    }, BASE);

    expect(request).toHaveBeenCalledTimes(1);
    const replyCall = request.mock.calls[0];
    expect(replyCall).toBeDefined();
    if (!replyCall) return;
    const [, calledInit] = replyCall;
    expect((calledInit as RequestInit).method).toBe("PATCH");
  });
});

// ---------------------------------------------------------------------------
// #1188: editReply / withdrawReply — PATCH body shapes
// ---------------------------------------------------------------------------

describe("submit editReply (#1188)", () => {
  it("PATCHes {baseVersionId, editReply:{replyId,text}} with no mentions key when none are given", async () => {
    const m = marker({ id: "c-1", replies: [{ id: "r-1", author: null, text: "Better words" }] });
    const bodies: Record<string, unknown>[] = [];
    const request = makeRequestFn(async (path, init) => {
      expect(path).toContain("/markers/c-1");
      expect(init?.method).toBe("PATCH");
      bodies.push(JSON.parse((init?.body as string) ?? "{}") as Record<string, unknown>);
      return markerPatchResponse(m, "V2");
    });
    const store = createMarkerOpStore({ request });
    await store.submit(WS, PATH, { kind: "editReply", markerId: "c-1", replyId: "r-1", text: "Better words" }, BASE);
    await store.submit(
      WS,
      PATH,
      { kind: "editReply", markerId: "c-1", replyId: "r-1", text: "Better words", mentions: [] },
      BASE
    );

    expect(bodies).toEqual([
      { baseVersionId: BASE, editReply: { replyId: "r-1", text: "Better words" } },
      { baseVersionId: BASE, editReply: { replyId: "r-1", text: "Better words" } },
    ]);
    const s = store.getState();
    expect(s.status).toBe("succeeded");
    if (s.status !== "succeeded") return;
    expect(s.versionId).toBe("V2");
  });

  it("adds mentions inside editReply only when non-empty", async () => {
    const m = marker({ id: "c-1" });
    let body: Record<string, unknown> = {};
    const request = makeRequestFn(async (_path, init) => {
      body = JSON.parse((init?.body as string) ?? "{}") as Record<string, unknown>;
      return markerPatchResponse(m, "V2");
    });
    const mention = { name: "Bob", principalId: "p-bob", principalKind: "user" as const };
    const store = createMarkerOpStore({ request });
    await store.submit(
      WS,
      PATH,
      { kind: "editReply", markerId: "c-1", replyId: "r-1", text: "cc @Bob", mentions: [mention] },
      BASE
    );
    expect(body).toEqual({
      baseVersionId: BASE,
      editReply: { replyId: "r-1", text: "cc @Bob", mentions: [mention] },
    });
  });
});

describe("a reply already removed elsewhere (#1188)", () => {
  async function replyGoneResponse(): Promise<Response> {
    const stale = staleResponse();
    const body = (await stale.json()) as Record<string, unknown>;
    return new Response(JSON.stringify({ ...body, detail: "reply_not_found" }), {
      status: stale.status,
      headers: { "Content-Type": "application/json" },
    });
  }

  for (const op of [
    { kind: "editReply" as const, markerId: "c-1", replyId: "r-gone", text: "New words" },
    { kind: "withdrawReply" as const, markerId: "c-1", replyId: "r-gone" },
  ]) {
    it(`${op.kind}: a 412 reply_not_found is a terminal failure, never the retryable stale state`, async () => {
      const store = createMarkerOpStore({ request: makeRequest(await replyGoneResponse()) });
      await store.submit(WS, PATH, op, BASE);
      const s = store.getState();
      expect(s.status).toBe("failed");
      if (s.status !== "failed" || s.failure.kind !== "envelope") throw new Error("expected an envelope failure");
      expect(s.failure.envelope.detail).toBe("reply_not_found");
    });
  }

  it("any other 412 stays stale", async () => {
    const store = createMarkerOpStore({ request: makeRequest(staleResponse()) });
    await store.submit(WS, PATH, { kind: "withdrawReply", markerId: "c-1", replyId: "r-1" }, BASE);
    expect(store.getState().status).toBe("stale");
  });
});

describe("submit withdrawReply (#1188)", () => {
  it("PATCHes {baseVersionId, withdrawReply:{replyId}} and counts as reply traffic", async () => {
    const telemetryEvents: string[] = [];
    const m = marker({ id: "c-1", replies: [] });
    let body: Record<string, unknown> = {};
    const request = makeRequestFn(async (path, init) => {
      expect(path).toContain("/markers/c-1");
      expect(init?.method).toBe("PATCH");
      body = JSON.parse((init?.body as string) ?? "{}") as Record<string, unknown>;
      return markerPatchResponse(m, "V3");
    });
    const store = createMarkerOpStore({
      request,
      telemetry: { emit: (event: string) => void telemetryEvents.push(event) },
    });
    await store.submit(WS, PATH, { kind: "withdrawReply", markerId: "c-1", replyId: "r-1" }, BASE);

    expect(body).toEqual({ baseVersionId: BASE, withdrawReply: { replyId: "r-1" } });
    expect(store.getState().status).toBe("succeeded");
    expect(telemetryEvents).toContain("web.marker.reply");
    expect(telemetryEvents).not.toContain("web.marker.resolve");
  });
});

// ---------------------------------------------------------------------------
// resolve: PATCH body shape
// ---------------------------------------------------------------------------

describe("submit resolve", () => {
  it("PATCHes {baseVersionId, status:'resolved'}", async () => {
    const m = marker({ id: "c-1", status: "resolved" });
    const request = makeRequestFn(async (path, init) => {
      expect(path).toContain("/markers/c-1");
      const body = JSON.parse((init?.body as string) ?? "{}") as Record<string, unknown>;
      expect(body["baseVersionId"]).toBe(BASE);
      expect(body["status"]).toBe("resolved");
      expect(body["addReply"]).toBeUndefined();
      return markerPatchResponse(m, "V3");
    });

    const store = createMarkerOpStore({ request });
    await store.submit(WS, PATH, { kind: "resolve", markerId: "c-1" }, BASE);

    const s = store.getState();
    expect(s.status).toBe("succeeded");
    if (s.status !== "succeeded") return;
    expect(s.versionId).toBe("V3");
  });
});

// ---------------------------------------------------------------------------
// parseDecisionOpBody (P1-4/P1-5 accept/reject 200 body — no `marker` field)
// ---------------------------------------------------------------------------

describe("parseDecisionOpBody", () => {
  it("accepts a well-formed body", () => {
    const result = parseDecisionOpBody({ versionId: "V2", content: "new text" });
    expect(result).toEqual({ versionId: "V2", content: "new text" });
  });

  it("rejects when versionId is missing", () => {
    expect(parseDecisionOpBody({ content: "x" })).toBeNull();
  });

  it("rejects when content is missing", () => {
    expect(parseDecisionOpBody({ versionId: "V2" })).toBeNull();
  });

  it("rejects when body is not an object", () => {
    expect(parseDecisionOpBody(null)).toBeNull();
    expect(parseDecisionOpBody("string")).toBeNull();
    expect(parseDecisionOpBody(42)).toBeNull();
  });

  it("does NOT require a marker field (unlike parseMarkerOpBody)", () => {
    expect(parseDecisionOpBody({ versionId: "V2", content: "x" })).not.toBeNull();
    // Sanity: parseMarkerOpBody rejects the exact same body (no marker).
    expect(parseMarkerOpBody({ versionId: "V2", content: "x" })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// accept / reject: PATCH body shape (P1-4/P1-5)
// ---------------------------------------------------------------------------

describe("submit accept", () => {
  it("PATCHes {baseVersionId, action:'accept'} with no other mutation fields; 200 {versionId, content} transitions to succeeded", async () => {
    const request = makeRequestFn(async (path, init) => {
      expect(path).toContain("/markers/s-1");
      const body = JSON.parse((init?.body as string) ?? "{}") as Record<string, unknown>;
      expect(body["baseVersionId"]).toBe(BASE);
      expect(body["action"]).toBe("accept");
      expect(Object.keys(body).sort()).toEqual(["action", "baseVersionId"]);
      return decisionResponse("V4", "document body after accept");
    });

    const store = createMarkerOpStore({ request });
    await store.submit(WS, PATH, { kind: "accept", markerId: "s-1" }, BASE);

    expect(request).toHaveBeenCalledTimes(1);
    const call = request.mock.calls[0];
    expect(call).toBeDefined();
    if (!call) return;
    const [calledPath, calledInit] = call;
    expect(calledPath).toContain("/markers/s-1");
    expect((calledInit as RequestInit).method).toBe("PATCH");

    const s = store.getState();
    expect(s.status).toBe("succeeded");
    if (s.status !== "succeeded") return;
    expect(s.versionId).toBe("V4");
    // Decision responses never echo a marker — orphaned can never be set here.
    expect(s.orphaned).toBeUndefined();
  });
});

describe("submit reject", () => {
  it("PATCHes {baseVersionId, action:'reject'}; 200 transitions to succeeded", async () => {
    const request = makeRequestFn(async (path, init) => {
      expect(path).toContain("/markers/s-1");
      const body = JSON.parse((init?.body as string) ?? "{}") as Record<string, unknown>;
      expect(body["baseVersionId"]).toBe(BASE);
      expect(body["action"]).toBe("reject");
      return decisionResponse("V4", "document body after reject");
    });

    const store = createMarkerOpStore({ request });
    await store.submit(WS, PATH, { kind: "reject", markerId: "s-1" }, BASE);

    expect(request).toHaveBeenCalledTimes(1);
    const call = request.mock.calls[0];
    expect(call).toBeDefined();
    if (!call) return;
    const [, calledInit] = call;
    expect((calledInit as RequestInit).method).toBe("PATCH");

    const s = store.getState();
    expect(s.status).toBe("succeeded");
    if (s.status !== "succeeded") return;
    expect(s.versionId).toBe("V4");
  });
});

// ---------------------------------------------------------------------------
// accept: 409 suggestion_orphaned → failed, daemon message surfaced verbatim
// ---------------------------------------------------------------------------

describe("accept: 409 suggestion_orphaned", () => {
  it("transitions to failed with the daemon's envelope message, non-retryable", async () => {
    const store = createMarkerOpStore({ request: makeRequest(suggestionOrphanedResponse()) });
    const op = { kind: "accept" as const, markerId: "s-1" };
    await store.submit(WS, PATH, op, BASE);

    const s = store.getState();
    expect(s.status).toBe("failed");
    if (s.status !== "failed") return;
    expect(s.op).toEqual(op);
    expect(s.failure.kind).toBe("envelope");
    if (s.failure.kind === "envelope") {
      expect(s.failure.envelope.code).toBe("suggestion_orphaned");
      expect(s.failure.envelope.retryable).toBe(false);
      expect(s.failure.envelope.message).toBe(
        "This suggestion no longer applies — the text it referenced has changed"
      );
    }
  });
});

// ---------------------------------------------------------------------------
// accept: 412 stale → op preserved (mirrors every other op's 412 handling)
// ---------------------------------------------------------------------------

describe("accept: 412 stale", () => {
  it("transitions to stale, op preserved", async () => {
    const store = createMarkerOpStore({ request: makeRequest(staleResponse()) });
    const op = { kind: "accept" as const, markerId: "s-1" };
    await store.submit(WS, PATH, op, BASE);

    const s = store.getState();
    expect(s.status).toBe("stale");
    if (s.status !== "stale") return;
    expect(s.op).toEqual(op);
    expect(s.failure.kind).toBe("envelope");
    if (s.failure.kind === "envelope") {
      expect(s.failure.envelope.code).toBe("precondition_failed");
    }
  });
});

describe("submit reject with a reason (#1171)", () => {
  async function bodyFor(op: { kind: "reject"; markerId: string; reason?: string }): Promise<Record<string, unknown>> {
    let seen: Record<string, unknown> = {};
    const request = makeRequestFn(async (_path, init) => {
      seen = JSON.parse((init?.body as string) ?? "{}") as Record<string, unknown>;
      return decisionResponse("V4", "document body after reject");
    });
    const store = createMarkerOpStore({ request });
    await store.submit(WS, PATH, op, BASE);
    expect(store.getState().status).toBe("succeeded");
    return seen;
  }

  it("sends the trimmed reason beside the action", async () => {
    expect(await bodyFor({ kind: "reject", markerId: "s-1", reason: "  Out of scope for v1 " })).toEqual({
      baseVersionId: BASE,
      action: "reject",
      reason: "Out of scope for v1",
    });
  });

  it("sends no reason key for a blank or absent reason", async () => {
    expect(await bodyFor({ kind: "reject", markerId: "s-1", reason: "   " })).toEqual({ baseVersionId: BASE, action: "reject" });
    expect(await bodyFor({ kind: "reject", markerId: "s-1" })).toEqual({ baseVersionId: BASE, action: "reject" });
  });
});

// ---------------------------------------------------------------------------
// accept/reject telemetry: distinct events, not lumped into web.marker.resolve
// ---------------------------------------------------------------------------

describe("accept/reject telemetry events", () => {
  it("emits web.marker.accept on accept success and web.marker.reject on reject success", async () => {
    const telemetryEvents: Array<{ event: string; tags: unknown }> = [];
    const telemetry = {
      emit(event: string, tags?: unknown) {
        telemetryEvents.push({ event, tags });
      },
    };

    const acceptStore = createMarkerOpStore({
      request: makeRequest(decisionResponse("V2", "x")),
      telemetry,
    });
    await acceptStore.submit(WS, PATH, { kind: "accept", markerId: "s-1" }, BASE);
    expect(
      telemetryEvents.some(
        (e) => e.event === "web.marker.accept" && (e.tags as Record<string, unknown>)["event"] === "success"
      )
    ).toBe(true);
    expect(telemetryEvents.some((e) => e.event === "web.marker.resolve")).toBe(false);

    telemetryEvents.length = 0;
    const rejectStore = createMarkerOpStore({
      request: makeRequest(decisionResponse("V3", "x")),
      telemetry,
    });
    await rejectStore.submit(WS, PATH, { kind: "reject", markerId: "s-1" }, BASE);
    expect(
      telemetryEvents.some(
        (e) => e.event === "web.marker.reject" && (e.tags as Record<string, unknown>)["event"] === "success"
      )
    ).toBe(true);
    expect(telemetryEvents.some((e) => e.event === "web.marker.resolve")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 412 → stale, op preserved
// ---------------------------------------------------------------------------

describe("412 stale", () => {
  it("transitions to stale, op (text) preserved, emits textPreservedOnConflict", async () => {
    const telemetryEvents: Array<{ event: string; tags: unknown }> = [];
    const store = createMarkerOpStore({
      request: makeRequest(staleResponse()),
      telemetry: {
        emit(event, tags) {
          telemetryEvents.push({ event, tags });
        },
      },
    });

    const op = { kind: "add" as const, anchor: { quote: "hello", spliceByteOffset: 0 }, text: "my draft" };
    await store.submit(WS, PATH, op, BASE);

    const s = store.getState();
    expect(s.status).toBe("stale");
    if (s.status !== "stale") return;

    // Op is preserved — the text is still accessible.
    expect(s.op).toEqual(op);
    if (s.op.kind === "add") {
      expect(s.op.text).toBe("my draft");
    }

    // Failure is the envelope.
    expect(s.failure.kind).toBe("envelope");
    if (s.failure.kind === "envelope") {
      expect(s.failure.envelope.code).toBe("precondition_failed");
    }

    // Telemetry emitted stale with textPreservedOnConflict.
    const staleEvent = telemetryEvents.find((e) => e.event === "web.marker.add" && (e.tags as Record<string, unknown>)["event"] === "stale");
    expect(staleEvent).toBeDefined();
    expect((staleEvent?.tags as Record<string, unknown>)["textPreservedOnConflict"]).toBe(1);
    expect((staleEvent?.tags as Record<string, unknown>)["editsPreserved"]).toBe(true);
  });

  // #1582: the phone queue reads `movedBy` off this envelope, so the store must
  // keep the host's body whole — the new fields and its sentence included.
  it("keeps a 412 envelope carrying staleReason/currentVersionId/movedBy verbatim (#1582)", async () => {
    const body = {
      code: "precondition_failed",
      action: "repull_reapply",
      retryable: false,
      message: "Claude (AI agent) changed this document since you loaded it.",
      staleReason: "document_moved",
      currentVersionId: "V9",
      movedBy: { name: "Claude", kind: "agent", versionId: "V8", at: "2026-11-20T15:00:00.000Z" },
    };
    const store = createMarkerOpStore({
      request: makeRequest(
        new Response(JSON.stringify(body), { status: 412, headers: { "Content-Type": "application/json" } })
      ),
    });

    await store.submit(WS, PATH, { kind: "add", anchor: { quote: "hello", spliceByteOffset: 0 }, text: "my draft" }, BASE);

    const s = store.getState();
    expect(s.status).toBe("stale");
    if (s.status !== "stale" || s.failure.kind !== "envelope") throw new Error("expected a stale envelope");
    expect(s.failure.envelope).toEqual(body);
  });
});

// ---------------------------------------------------------------------------
// 400 → failed, op preserved
// ---------------------------------------------------------------------------

describe("400 bad_request", () => {
  it("transitions to failed, op preserved, no version advance, non-retryable + no 'saved locally' (FG-002)", async () => {
    const store = createMarkerOpStore({ request: makeRequest(badRequestResponse()) });
    const op = { kind: "add" as const, anchor: { quote: "a", spliceByteOffset: 0 }, text: "bad-->" };
    await store.submit(WS, PATH, op, BASE);

    const s = store.getState();
    expect(s.status).toBe("failed");
    if (s.status !== "failed") return;
    expect(s.op).toEqual(op);
    expect(s.failure.kind).toBe("envelope");
    if (s.failure.kind === "envelope") {
      expect(s.failure.envelope.code).toBe("bad_request");
      // A failed comment submit never claims success and an agent must not retry-loop.
      expect(s.failure.envelope.retryable).toBe(false);
      expect(s.failure.envelope.message.toLowerCase()).not.toContain("saved locally");
    }
  });
});

// ---------------------------------------------------------------------------
// 400 base_required → failed, op preserved (FG-002)
// ---------------------------------------------------------------------------

describe("400 base_required", () => {
  it("transitions to failed, comment text preserved, non-retryable, re-pull message", async () => {
    const store = createMarkerOpStore({ request: makeRequest(baseRequiredResponse()) });
    const op = { kind: "add" as const, anchor: { quote: "a", spliceByteOffset: 0 }, text: "my comment" };
    await store.submit(WS, PATH, op, "");

    const s = store.getState();
    expect(s.status).toBe("failed");
    if (s.status !== "failed") return;
    // The composed comment is never discarded.
    expect(s.op).toEqual(op);
    expect(s.failure.kind).toBe("envelope");
    if (s.failure.kind === "envelope") {
      expect(s.failure.envelope.code).toBe("base_required");
      expect(s.failure.envelope.retryable).toBe(false);
      expect(s.failure.envelope.message.toLowerCase()).not.toContain("saved locally");
    }
  });
});

// ---------------------------------------------------------------------------
// 404 → failed, op preserved
// ---------------------------------------------------------------------------

describe("404 not_found", () => {
  it("transitions to failed, op preserved", async () => {
    const store = createMarkerOpStore({ request: makeRequest(notFoundResponse()) });
    const op = { kind: "reply" as const, markerId: "c-gone", text: "hello" };
    await store.submit(WS, PATH, op, BASE);

    const s = store.getState();
    expect(s.status).toBe("failed");
    if (s.status !== "failed") return;
    expect(s.op).toEqual(op);
    expect(s.failure.kind).toBe("envelope");
    if (s.failure.kind === "envelope") {
      expect(s.failure.envelope.code).toBe("not_found");
    }
  });
});

// ---------------------------------------------------------------------------
// Transport throw → failed unreachable
// ---------------------------------------------------------------------------

describe("transport failure", () => {
  it("transitions to failed unreachable, op preserved", async () => {
    const request = vi.fn(async (): Promise<Response> => {
      throw new TypeError("fetch failed");
    });

    const store = createMarkerOpStore({ request });
    const op = { kind: "add" as const, anchor: { quote: "hello", spliceByteOffset: 0 }, text: "draft" };
    await store.submit(WS, PATH, op, BASE);

    const s = store.getState();
    expect(s.status).toBe("failed");
    if (s.status !== "failed") return;
    expect(s.op).toEqual(op);
    expect(s.failure.kind).toBe("unreachable");
  });
});

// ---------------------------------------------------------------------------
// malformed-response: reached-but-bad-response cases (distinct from unreachable)
// ---------------------------------------------------------------------------

describe("malformed-response: non-OK response with non-envelope body", () => {
  it("transitions to failed malformed-response (not unreachable), emits malformed_response errorCode", async () => {
    const telemetryEvents: Array<{ event: string; tags: Record<string, unknown> }> = [];
    // 500 with HTML body — daemon was reached but returned a non-envelope non-JSON body.
    const request = vi.fn(async (): Promise<Response> =>
      new Response("<html>Internal Server Error</html>", {
        status: 500,
        headers: { "Content-Type": "text/html" },
      })
    );

    const store = createMarkerOpStore({
      request,
      telemetry: {
        emit(event, tags) {
          telemetryEvents.push({ event, tags: tags as Record<string, unknown> });
        },
      },
    });

    const op = { kind: "add" as const, anchor: { quote: "a", spliceByteOffset: 0 }, text: "draft" };
    await store.submit(WS, PATH, op, BASE);

    const s = store.getState();
    expect(s.status).toBe("failed");
    if (s.status !== "failed") return;
    expect(s.op).toEqual(op);
    // Must be malformed-response, NOT unreachable — the daemon was reached.
    expect(s.failure.kind).toBe("malformed-response");

    // Telemetry must record malformed_response, not unreachable.
    const errorEvent = telemetryEvents.find(
      (e) => e.event === "web.marker.add" && e.tags["event"] === "error"
    );
    expect(errorEvent).toBeDefined();
    expect(errorEvent?.tags["errorCode"]).toBe("malformed_response");
    expect(errorEvent?.tags["errorCode"]).not.toBe("unreachable");
  });
});

describe("malformed-response: 200 with JSON parse failure", () => {
  it("transitions to failed malformed-response, emits malformed_response errorCode", async () => {
    const telemetryEvents: Array<{ event: string; tags: Record<string, unknown> }> = [];
    // 200 but body is not valid JSON.
    const request = vi.fn(async (): Promise<Response> =>
      new Response("not-json!", {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );

    const store = createMarkerOpStore({
      request,
      telemetry: {
        emit(event, tags) {
          telemetryEvents.push({ event, tags: tags as Record<string, unknown> });
        },
      },
    });

    const op = { kind: "add" as const, anchor: { quote: "a", spliceByteOffset: 0 }, text: "draft" };
    await store.submit(WS, PATH, op, BASE);

    const s = store.getState();
    expect(s.status).toBe("failed");
    if (s.status !== "failed") return;
    expect(s.failure.kind).toBe("malformed-response");

    const errorEvent = telemetryEvents.find(
      (e) => e.event === "web.marker.add" && e.tags["event"] === "error"
    );
    expect(errorEvent).toBeDefined();
    expect(errorEvent?.tags["errorCode"]).toBe("malformed_response");
  });
});

describe("malformed-response: 200 with valid JSON but invalid contract (parseMarkerOpBody null)", () => {
  it("transitions to failed malformed-response, emits malformed_response errorCode", async () => {
    const telemetryEvents: Array<{ event: string; tags: Record<string, unknown> }> = [];
    // 200 with valid JSON but missing the required versionId field.
    const request = vi.fn(async (): Promise<Response> =>
      new Response(JSON.stringify({ marker: { id: "c-1" } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );

    const store = createMarkerOpStore({
      request,
      telemetry: {
        emit(event, tags) {
          telemetryEvents.push({ event, tags: tags as Record<string, unknown> });
        },
      },
    });

    const op = { kind: "reply" as const, markerId: "c-1", text: "noted" };
    await store.submit(WS, PATH, op, BASE);

    const s = store.getState();
    expect(s.status).toBe("failed");
    if (s.status !== "failed") return;
    expect(s.failure.kind).toBe("malformed-response");

    const errorEvent = telemetryEvents.find(
      (e) => e.event === "web.marker.reply" && e.tags["event"] === "error"
    );
    expect(errorEvent).toBeDefined();
    expect(errorEvent?.tags["errorCode"]).toBe("malformed_response");
  });
});

// ---------------------------------------------------------------------------
// Inflight dedup
// ---------------------------------------------------------------------------

describe("inflight dedup", () => {
  it("second submit while posting returns same promise (no overlap)", async () => {
    let resolveFirst!: (r: Response) => void;
    const firstPromise = new Promise<Response>((res) => {
      resolveFirst = res;
    });

    let callCount = 0;
    const request = vi.fn(async (): Promise<Response> => {
      callCount += 1;
      return firstPromise;
    });

    const store = createMarkerOpStore({ request });
    const op = { kind: "add" as const, anchor: { quote: "a", spliceByteOffset: 0 }, text: "t" };

    const p1 = store.submit(WS, PATH, op, BASE);
    const p2 = store.submit(WS, PATH, op, BASE);

    // Both should be the same promise.
    expect(p1).toBe(p2);

    // Only one request was made.
    expect(callCount).toBe(1);

    // Resolve the first and await.
    resolveFirst(markerAddResponse(marker(), "V1"));
    await p1;
  });
});

// ---------------------------------------------------------------------------
// Generation / reset: late 200 after reset is dropped
// ---------------------------------------------------------------------------

describe("reset + generation", () => {
  it("late 200 after reset does not bleed state", async () => {
    let resolveRequest!: (r: Response) => void;
    const requestPromise = new Promise<Response>((res) => {
      resolveRequest = res;
    });

    const request = vi.fn(async (): Promise<Response> => requestPromise);
    const store = createMarkerOpStore({ request });
    const op = { kind: "add" as const, anchor: { quote: "a", spliceByteOffset: 0 }, text: "t" };

    const p = store.submit(WS, PATH, op, BASE);

    // Reset before the response arrives — bumps generation.
    store.reset();
    expect(store.getState().status).toBe("idle");

    // Now resolve the request — it should be dropped due to stale generation.
    resolveRequest(markerAddResponse(marker(), "V1"));
    await p;

    // State stays idle — the late 200 was silently dropped.
    expect(store.getState().status).toBe("idle");
  });
});

// ---------------------------------------------------------------------------
// spanKindForQuote — direct unit assertions
// ---------------------------------------------------------------------------

describe("spanKindForQuote", () => {
  it("returns 'multi' when quote contains \\n\\n", () => {
    expect(spanKindForQuote("first paragraph\n\nsecond paragraph")).toBe("multi");
  });

  it("returns 'single' for a plain single-paragraph quote", () => {
    expect(spanKindForQuote("ship by Q3")).toBe("single");
  });

  it("returns 'single' for an empty string", () => {
    expect(spanKindForQuote("")).toBe("single");
  });

  it("returns 'single' for whitespace-only strings", () => {
    expect(spanKindForQuote("   ")).toBe("single");
    expect(spanKindForQuote("\n")).toBe("single");
    expect(spanKindForQuote("\n \n")).toBe("single");
  });
});

// ---------------------------------------------------------------------------
// spanKind telemetry on add ops
// ---------------------------------------------------------------------------

describe("spanKind telemetry — add op with multi-paragraph quote", () => {
  it("emits spanKind:'multi' on both attempt and success when quote contains \\n\\n", async () => {
    const telemetryEvents: Array<{ event: string; tags: Record<string, unknown> }> = [];
    const m = marker({ id: "c-multi" });
    const store = createMarkerOpStore({
      request: makeRequest(markerAddResponse(m, "V1")),
      telemetry: {
        emit(event, tags) {
          telemetryEvents.push({ event, tags: tags as Record<string, unknown> });
        },
      },
    });

    await store.submit(WS, PATH, {
      kind: "add",
      anchor: { quote: "first paragraph\n\nsecond paragraph", spliceByteOffset: 0 },
      text: "spans two paragraphs",
    }, BASE);

    const attemptEvent = telemetryEvents.find(
      (e) => e.event === "web.marker.add" && e.tags["event"] === "attempt"
    );
    const successEvent = telemetryEvents.find(
      (e) => e.event === "web.marker.add" && e.tags["event"] === "success"
    );

    expect(attemptEvent).toBeDefined();
    expect(attemptEvent?.tags["spanKind"]).toBe("multi");

    expect(successEvent).toBeDefined();
    expect(successEvent?.tags["spanKind"]).toBe("multi");
  });

  it("emits spanKind:'single' on both attempt and success for a single-block quote", async () => {
    const telemetryEvents: Array<{ event: string; tags: Record<string, unknown> }> = [];
    const m = marker({ id: "c-single" });
    const store = createMarkerOpStore({
      request: makeRequest(markerAddResponse(m, "V1")),
      telemetry: {
        emit(event, tags) {
          telemetryEvents.push({ event, tags: tags as Record<string, unknown> });
        },
      },
    });

    await store.submit(WS, PATH, {
      kind: "add",
      anchor: { quote: "ship by Q3", spliceByteOffset: 42 },
      text: "can we pull to Q2?",
    }, BASE);

    const attemptEvent = telemetryEvents.find(
      (e) => e.event === "web.marker.add" && e.tags["event"] === "attempt"
    );
    const successEvent = telemetryEvents.find(
      (e) => e.event === "web.marker.add" && e.tags["event"] === "success"
    );

    expect(attemptEvent).toBeDefined();
    expect(attemptEvent?.tags["spanKind"]).toBe("single");

    expect(successEvent).toBeDefined();
    expect(successEvent?.tags["spanKind"]).toBe("single");
  });
});

// ---------------------------------------------------------------------------
// spanKind telemetry — reply and resolve ops emit NO spanKind key
// ---------------------------------------------------------------------------

describe("spanKind telemetry — reply op emits no spanKind", () => {
  it("reply attempt and success events do not include spanKind", async () => {
    const telemetryEvents: Array<{ event: string; tags: Record<string, unknown> }> = [];
    const m = marker({ id: "c-1", replies: [{ author: null, text: "noted" }] });
    const store = createMarkerOpStore({
      request: makeRequest(markerPatchResponse(m, "V2")),
      telemetry: {
        emit(event, tags) {
          telemetryEvents.push({ event, tags: tags as Record<string, unknown> });
        },
      },
    });

    await store.submit(WS, PATH, {
      kind: "reply",
      markerId: "c-1",
      text: "noted",
    }, BASE);

    for (const e of telemetryEvents) {
      expect(Object.prototype.hasOwnProperty.call(e.tags, "spanKind")).toBe(false);
    }
  });
});

describe("spanKind telemetry — resolve op emits no spanKind", () => {
  it("resolve attempt and success events do not include spanKind", async () => {
    const telemetryEvents: Array<{ event: string; tags: Record<string, unknown> }> = [];
    const m = marker({ id: "c-1", status: "resolved" });
    const store = createMarkerOpStore({
      request: makeRequest(markerPatchResponse(m, "V3")),
      telemetry: {
        emit(event, tags) {
          telemetryEvents.push({ event, tags: tags as Record<string, unknown> });
        },
      },
    });

    await store.submit(WS, PATH, { kind: "resolve", markerId: "c-1" }, BASE);

    for (const e of telemetryEvents) {
      expect(Object.prototype.hasOwnProperty.call(e.tags, "spanKind")).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// orphaned-on-add: daemon returns orphaned:true → succeeded state carries it
// ---------------------------------------------------------------------------

describe("orphaned-on-add", () => {
  it("succeeded state carries orphaned:true when daemon response has orphaned:true", async () => {
    const m = marker({ id: "c-orphaned", orphaned: true });
    const store = createMarkerOpStore({
      request: makeRequest(markerAddResponse(m, "V1")),
    });

    await store.submit(WS, PATH, {
      kind: "add",
      anchor: { quote: "text no longer in doc", spliceByteOffset: 0 },
      text: "my comment",
    }, BASE);

    const s = store.getState();
    expect(s.status).toBe("succeeded");
    if (s.status !== "succeeded") return;
    expect(s.versionId).toBe("V1");
    expect(s.orphaned).toBe(true);
  });

  it("succeeded state does NOT carry orphaned when daemon response has no orphaned flag", async () => {
    const m = marker({ id: "c-normal" });
    const store = createMarkerOpStore({
      request: makeRequest(markerAddResponse(m, "V1")),
    });

    await store.submit(WS, PATH, {
      kind: "add",
      anchor: { quote: "ship by Q3", spliceByteOffset: 8 },
      text: "can we pull to Q2?",
    }, BASE);

    const s = store.getState();
    expect(s.status).toBe("succeeded");
    if (s.status !== "succeeded") return;
    expect(s.orphaned).toBeUndefined();
  });

  it("emits orphanedOnAdd:1 telemetry on success when orphaned", async () => {
    const telemetryEvents: Array<{ event: string; tags: Record<string, unknown> }> = [];
    const m = marker({ id: "c-orphaned", orphaned: true });
    const store = createMarkerOpStore({
      request: makeRequest(markerAddResponse(m, "V1")),
      telemetry: {
        emit(event, tags) {
          telemetryEvents.push({ event, tags: tags as Record<string, unknown> });
        },
      },
    });

    await store.submit(WS, PATH, {
      kind: "add",
      anchor: { quote: "text no longer in doc", spliceByteOffset: 0 },
      text: "my comment",
    }, BASE);

    const successEvent = telemetryEvents.find(
      (e) => e.event === "web.marker.add" && e.tags["event"] === "success"
    );
    expect(successEvent).toBeDefined();
    expect(successEvent?.tags["orphanedOnAdd"]).toBe(1);
  });

  it("does NOT emit orphanedOnAdd telemetry on a normal (non-orphaned) add success", async () => {
    const telemetryEvents: Array<{ event: string; tags: Record<string, unknown> }> = [];
    const m = marker({ id: "c-normal" });
    const store = createMarkerOpStore({
      request: makeRequest(markerAddResponse(m, "V1")),
      telemetry: {
        emit(event, tags) {
          telemetryEvents.push({ event, tags: tags as Record<string, unknown> });
        },
      },
    });

    await store.submit(WS, PATH, {
      kind: "add",
      anchor: { quote: "ship by Q3", spliceByteOffset: 8 },
      text: "on track",
    }, BASE);

    const successEvent = telemetryEvents.find(
      (e) => e.event === "web.marker.add" && e.tags["event"] === "success"
    );
    expect(successEvent).toBeDefined();
    expect(Object.prototype.hasOwnProperty.call(successEvent?.tags, "orphanedOnAdd")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// orphaned-on-patch: reply/resolve that returns orphaned:true → orphanedOnPatch telemetry
// ---------------------------------------------------------------------------

describe("orphaned-on-patch: reply op with orphaned:true", () => {
  it("succeeded state carries orphaned:true and telemetry emits orphanedOnPatch:1", async () => {
    const telemetryEvents: Array<{ event: string; tags: Record<string, unknown> }> = [];
    const m = marker({ id: "c-1", orphaned: true, replies: [{ author: null, text: "noted" }] });
    const store = createMarkerOpStore({
      request: makeRequest(markerPatchResponse(m, "V2")),
      telemetry: {
        emit(event, tags) {
          telemetryEvents.push({ event, tags: tags as Record<string, unknown> });
        },
      },
    });

    await store.submit(WS, PATH, { kind: "reply", markerId: "c-1", text: "noted" }, BASE);

    const s = store.getState();
    expect(s.status).toBe("succeeded");
    if (s.status !== "succeeded") return;
    expect(s.orphaned).toBe(true);

    // Must emit orphanedOnPatch (not orphanedOnAdd) on the reply event.
    const successEvent = telemetryEvents.find(
      (e) => e.event === "web.marker.reply" && e.tags["event"] === "success"
    );
    expect(successEvent).toBeDefined();
    expect(successEvent?.tags["orphanedOnPatch"]).toBe(1);
    expect(Object.prototype.hasOwnProperty.call(successEvent?.tags, "orphanedOnAdd")).toBe(false);
  });

  it("non-orphaned reply does NOT emit orphanedOnPatch", async () => {
    const telemetryEvents: Array<{ event: string; tags: Record<string, unknown> }> = [];
    const m = marker({ id: "c-1", replies: [{ author: null, text: "noted" }] });
    const store = createMarkerOpStore({
      request: makeRequest(markerPatchResponse(m, "V2")),
      telemetry: {
        emit(event, tags) {
          telemetryEvents.push({ event, tags: tags as Record<string, unknown> });
        },
      },
    });

    await store.submit(WS, PATH, { kind: "reply", markerId: "c-1", text: "noted" }, BASE);

    const successEvent = telemetryEvents.find(
      (e) => e.event === "web.marker.reply" && e.tags["event"] === "success"
    );
    expect(successEvent).toBeDefined();
    expect(Object.prototype.hasOwnProperty.call(successEvent?.tags, "orphanedOnPatch")).toBe(false);
  });
});

describe("orphaned-on-patch: resolve op with orphaned:true", () => {
  it("succeeded state carries orphaned:true and telemetry emits orphanedOnPatch:1", async () => {
    const telemetryEvents: Array<{ event: string; tags: Record<string, unknown> }> = [];
    const m = marker({ id: "c-1", orphaned: true, status: "resolved" });
    const store = createMarkerOpStore({
      request: makeRequest(markerPatchResponse(m, "V3")),
      telemetry: {
        emit(event, tags) {
          telemetryEvents.push({ event, tags: tags as Record<string, unknown> });
        },
      },
    });

    await store.submit(WS, PATH, { kind: "resolve", markerId: "c-1" }, BASE);

    const s = store.getState();
    expect(s.status).toBe("succeeded");
    if (s.status !== "succeeded") return;
    expect(s.orphaned).toBe(true);

    const successEvent = telemetryEvents.find(
      (e) => e.event === "web.marker.resolve" && e.tags["event"] === "success"
    );
    expect(successEvent).toBeDefined();
    expect(successEvent?.tags["orphanedOnPatch"]).toBe(1);
    expect(Object.prototype.hasOwnProperty.call(successEvent?.tags, "orphanedOnAdd")).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// quoteSpansProseAndTable — predicate unit assertions
// ---------------------------------------------------------------------------

describe("quoteSpansProseAndTable", () => {
  it("(a) returns true for paragraph tail then blank line then table header, delimiter, and cells", () => {
    const quote = [
      "This is a prose paragraph tail.",
      "",
      "| Header A | Header B |",
      "| --- | --- |",
      "| cell 1 | cell 2 |",
    ].join("\n");
    expect(quoteSpansProseAndTable(quote)).toBe(true);
  });

  it("(b) returns false for pure-prose multi-paragraph quote", () => {
    const quote = [
      "First paragraph line one.",
      "First paragraph line two.",
      "",
      "Second paragraph line one.",
      "Second paragraph line two.",
    ].join("\n");
    expect(quoteSpansProseAndTable(quote)).toBe(false);
  });

  it("(c) returns false for pure-table quote (only pipe rows plus delimiter plus blanks)", () => {
    const quote = [
      "| Name | Value |",
      "| --- | --- |",
      "| foo | 1 |",
      "| bar | 2 |",
      "",
    ].join("\n");
    expect(quoteSpansProseAndTable(quote)).toBe(false);
  });

  it("(d) returns false for empty string", () => {
    expect(quoteSpansProseAndTable("")).toBe(false);
  });

  it("(d) returns false for whitespace-only string", () => {
    expect(quoteSpansProseAndTable("   \n  \n\t")).toBe(false);
  });

  it("(e) returns true when table-rows come before blank then prose-line (order-independent)", () => {
    const quote = [
      "| Col A | Col B |",
      "| --- | --- |",
      "| val 1 | val 2 |",
      "",
      "This is a prose line after the table.",
    ].join("\n");
    expect(quoteSpansProseAndTable(quote)).toBe(true);
  });

  it("(f) [KNOWN PIPE-HEURISTIC LIMITATION] returns true for multi-line pure-prose where one line contains a pipe", () => {
    // This documents the intentional false-positive: a prose selection like
    // "Run `ls | grep foo` to filter.\n\nThen review the output." has a pipe on
    // line 1 and no-pipe on line 2, so the predicate returns true even though
    // there is no GFM table. Callers in the UI MUST gate on an additional DOM
    // <table>-ancestor check; the store uses this result as a best-effort
    // telemetry signal only (see JSDoc on quoteSpansProseAndTable).
    const quote = [
      "Run `ls | grep foo` to filter.",
      "",
      "Then review the output.",
    ].join("\n");
    // The predicate returns true — this is expected and documented behaviour.
    // It is NOT a classification signal on its own; UI callers add DOM confirmation.
    expect(quoteSpansProseAndTable(quote)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// surface telemetry — add ops with cross-boundary quote
// ---------------------------------------------------------------------------

describe("surface telemetry — add op with mixed (prose+table) quote", () => {
  it("emits surface:'mixed' on both attempt and success when quote crosses prose/table boundary", async () => {
    const telemetryEvents: Array<{ event: string; tags: Record<string, unknown> }> = [];
    const m = marker({ id: "c-mixed" });
    const store = createMarkerOpStore({
      request: makeRequest(markerAddResponse(m, "V1")),
      telemetry: {
        emit(event, tags) {
          telemetryEvents.push({ event, tags: tags as Record<string, unknown> });
        },
      },
    });

    const crossBoundaryQuote = [
      "End of a prose paragraph.",
      "",
      "| Col A | Col B |",
      "| --- | --- |",
      "| cell 1 | cell 2 |",
    ].join("\n");

    await store.submit(WS, PATH, {
      kind: "add",
      anchor: { quote: crossBoundaryQuote, spliceByteOffset: 0 },
      text: "spans prose and table",
    }, BASE);

    const attemptEvent = telemetryEvents.find(
      (e) => e.event === "web.marker.add" && e.tags["event"] === "attempt"
    );
    const successEvent = telemetryEvents.find(
      (e) => e.event === "web.marker.add" && e.tags["event"] === "success"
    );

    expect(attemptEvent).toBeDefined();
    expect(attemptEvent?.tags["surface"]).toBe("mixed");

    expect(successEvent).toBeDefined();
    expect(successEvent?.tags["surface"]).toBe("mixed");
  });

  it("does NOT emit surface key on attempt or success when quote is pure prose", async () => {
    const telemetryEvents: Array<{ event: string; tags: Record<string, unknown> }> = [];
    const m = marker({ id: "c-prose-only" });
    const store = createMarkerOpStore({
      request: makeRequest(markerAddResponse(m, "V1")),
      telemetry: {
        emit(event, tags) {
          telemetryEvents.push({ event, tags: tags as Record<string, unknown> });
        },
      },
    });

    await store.submit(WS, PATH, {
      kind: "add",
      anchor: { quote: "just a plain prose sentence without any table syntax", spliceByteOffset: 0 },
      text: "a comment on pure prose",
    }, BASE);

    const attemptEvent = telemetryEvents.find(
      (e) => e.event === "web.marker.add" && e.tags["event"] === "attempt"
    );
    const successEvent = telemetryEvents.find(
      (e) => e.event === "web.marker.add" && e.tags["event"] === "success"
    );

    expect(attemptEvent).toBeDefined();
    expect(Object.prototype.hasOwnProperty.call(attemptEvent?.tags, "surface")).toBe(false);

    expect(successEvent).toBeDefined();
    expect(Object.prototype.hasOwnProperty.call(successEvent?.tags, "surface")).toBe(false);
  });

  it("reply op events never carry a surface key", async () => {
    const telemetryEvents: Array<{ event: string; tags: Record<string, unknown> }> = [];
    const m = marker({ id: "c-1", replies: [{ author: null, text: "noted" }] });
    const store = createMarkerOpStore({
      request: makeRequest(markerPatchResponse(m, "V2")),
      telemetry: {
        emit(event, tags) {
          telemetryEvents.push({ event, tags: tags as Record<string, unknown> });
        },
      },
    });

    await store.submit(WS, PATH, {
      kind: "reply",
      markerId: "c-1",
      text: "noted",
    }, BASE);

    for (const e of telemetryEvents) {
      expect(Object.prototype.hasOwnProperty.call(e.tags, "surface")).toBe(false);
    }
  });

  it("resolve op events never carry a surface key", async () => {
    const telemetryEvents: Array<{ event: string; tags: Record<string, unknown> }> = [];
    const m = marker({ id: "c-1", status: "resolved" });
    const store = createMarkerOpStore({
      request: makeRequest(markerPatchResponse(m, "V3")),
      telemetry: {
        emit(event, tags) {
          telemetryEvents.push({ event, tags: tags as Record<string, unknown> });
        },
      },
    });

    await store.submit(WS, PATH, { kind: "resolve", markerId: "c-1" }, BASE);

    for (const e of telemetryEvents) {
      expect(Object.prototype.hasOwnProperty.call(e.tags, "surface")).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------
// mentions/assign ops
// ---------------------------------------------------------------------------

describe("mentions/assign ops", () => {
  it("add op includes mentions in the POST body when non-empty", async () => {
    const request = makeRequest(markerAddResponse(marker(), "V1"));
    const store = createMarkerOpStore({ request });
    await store.submit(WS, PATH, {
      kind: "add",
      anchor: { quote: "q", spliceByteOffset: 3 },
      text: "hi @Maya",
      mentions: [{ name: "Maya", principalId: "01H" }],
    }, BASE);
    const body = JSON.parse((request.mock.calls[0]![1] as { body: string }).body) as Record<string, unknown>;
    expect(body["mentions"]).toEqual([{ name: "Maya", principalId: "01H" }]);
  });

  it("add op omits mentions key when absent or empty", async () => {
    const request = makeRequest(markerAddResponse(marker(), "V1"));
    const store = createMarkerOpStore({ request });
    await store.submit(WS, PATH, { kind: "add", anchor: { quote: "q", spliceByteOffset: 3 }, text: "hi", mentions: [] }, BASE);
    const body = JSON.parse((request.mock.calls[0]![1] as { body: string }).body) as Record<string, unknown>;
    expect("mentions" in body).toBe(false);
  });

  it("reply op includes mentions in addReply", async () => {
    const request = makeRequest(markerPatchResponse(marker({ id: "c-1" }), "V2"));
    const store = createMarkerOpStore({ request });
    await store.submit(WS, PATH, { kind: "reply", markerId: "c-1", text: "ping", mentions: [{ name: "Dana" }] }, BASE);
    const body = JSON.parse((request.mock.calls[0]![1] as { body: string }).body) as { addReply: Record<string, unknown> };
    expect(body.addReply["mentions"]).toEqual([{ name: "Dana" }]);
  });

  it("assign op PATCHes assignedTo (set) and null (clear)", async () => {
    const request = makeRequest(markerPatchResponse(marker({ id: "c-1" }), "V3"));
    const store = createMarkerOpStore({ request });
    await store.submit(WS, PATH, { kind: "assign", markerId: "c-1", assignee: { name: "Maya", principalId: "01H" } }, BASE);
    expect((request.mock.calls[0]![0] as string)).toContain("/markers/c-1");
    const setBody = JSON.parse((request.mock.calls[0]![1] as { body: string }).body) as Record<string, unknown>;
    expect(setBody["assignedTo"]).toEqual({ name: "Maya", principalId: "01H" });
    expect((request.mock.calls[0]![1] as { method: string }).method).toBe("PATCH");

    const request2 = makeRequest(markerPatchResponse(marker({ id: "c-1" }), "V4"));
    const store2 = createMarkerOpStore({ request: request2 });
    await store2.submit(WS, PATH, { kind: "assign", markerId: "c-1", assignee: null }, BASE);
    expect(store2.getState().status).toBe("succeeded");
    const clearBody = JSON.parse((request2.mock.calls[0]![1] as { body: string }).body) as Record<string, unknown>;
    expect("assignedTo" in clearBody).toBe(true);
    expect(clearBody["assignedTo"]).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// markerOpStateForDoc — doc-scope guard (backlog e0ad732ea2de)
// ---------------------------------------------------------------------------

describe("markerOpStateForDoc", () => {
  const failed = {
    status: "failed",
    ws: WS,
    path: PATH,
    op: { kind: "add", anchor: { quote: "q", spliceByteOffset: 3 }, text: "hi" },
    failure: { kind: "unreachable" },
  } as const satisfies MarkerOpState;

  it("passes an op through unchanged for its own document (same identity)", () => {
    expect(markerOpStateForDoc(failed, { ws: WS, path: PATH })).toBe(failed);
  });

  it("masks an op from another PATH in the same workspace", () => {
    expect(markerOpStateForDoc(failed, { ws: WS, path: "other.md" })).toEqual({ status: "idle" });
  });

  it("masks an op from another WORKSPACE at the same path", () => {
    expect(markerOpStateForDoc(failed, { ws: "ws-2", path: PATH })).toEqual({ status: "idle" });
  });

  it("masks any non-idle op while no document is loaded", () => {
    expect(markerOpStateForDoc(failed, null)).toEqual({ status: "idle" });
  });

  it("passes idle through for every doc argument", () => {
    const idle = { status: "idle" } as const;
    expect(markerOpStateForDoc(idle, { ws: WS, path: PATH })).toBe(idle);
    expect(markerOpStateForDoc(idle, null)).toBe(idle);
  });

  it("scopes every non-idle status, not just the banner-owning ones", () => {
    const op = failed.op;
    const other = { ws: "ws-2", path: "elsewhere.md" };
    const states: MarkerOpState[] = [
      { status: "posting", ws: WS, path: PATH, op, baseVersionId: BASE },
      { status: "succeeded", ws: WS, path: PATH, op, versionId: "V1" },
      { status: "stale", ws: WS, path: PATH, op, failure: { kind: "unreachable" } },
      failed,
    ];
    for (const s of states) {
      expect(markerOpStateForDoc(s, other)).toEqual({ status: "idle" });
      expect(markerOpStateForDoc(s, { ws: WS, path: PATH })).toBe(s);
    }
  });

  it("does not mutate or discard the scoped-out op — the store still holds it", async () => {
    const request = makeRequest(markerAddResponse(marker(), "V1"));
    const store = createMarkerOpStore({ request });
    await store.submit(WS, PATH, { kind: "add", anchor: { quote: "q", spliceByteOffset: 3 }, text: "hi" }, BASE);
    const held = store.getState();
    expect(markerOpStateForDoc(held, { ws: "ws-2", path: PATH })).toEqual({ status: "idle" });
    // Returning to the op's own document restores it intact.
    expect(markerOpStateForDoc(store.getState(), { ws: WS, path: PATH })).toBe(held);
  });
});

// ---------------------------------------------------------------------------
// #250 D1/D2: addQuestion / answer / reopen
// ---------------------------------------------------------------------------

describe("submit addQuestion (#250 D1)", () => {
  it("POSTs {type:'question', anchor, payload:{prompt}} with no options/assignedTo when unset", async () => {
    const m = marker({ id: "q-1", type: "question" });
    const request = makeRequestFn(async (path, init) => {
      expect(path).toBe(markerOpPath(WS, PATH));
      const body = JSON.parse((init?.body as string) ?? "{}") as Record<string, unknown>;
      expect(body["baseVersionId"]).toBe(BASE);
      expect(body["type"]).toBe("question");
      expect(body["anchor"]).toEqual({ quote: "ship by Q3", spliceByteOffset: 12 });
      expect(body["payload"]).toEqual({ prompt: "Is Q3 realistic?" });
      expect(body["assignedTo"]).toBeUndefined();
      expect(body["mentions"]).toBeUndefined();
      // Phase 4: no requirement chosen, no key at all.
      expect("requires" in body).toBe(false);
      return markerAddResponse(m, "V2");
    });

    const store = createMarkerOpStore({ request });
    await store.submit(
      WS,
      PATH,
      {
        kind: "addQuestion",
        anchor: { quote: "ship by Q3", spliceByteOffset: 12 },
        prompt: "Is Q3 realistic?",
      },
      BASE
    );

    expect((request.mock.calls[0]![1] as RequestInit).method).toBe("POST");
    expect(store.getState().status).toBe("succeeded");
  });

  it("carries options, assignedTo and mentions when given", async () => {
    const m = marker({ id: "q-2", type: "question" });
    const request = makeRequestFn(async (_path, init) => {
      const body = JSON.parse((init?.body as string) ?? "{}") as Record<string, unknown>;
      expect(body["payload"]).toEqual({
        prompt: "Which quarter?",
        options: ["Q3", "Q4"],
      });
      expect(body["assignedTo"]).toEqual({ name: "Dana", principalId: "p-dana" });
      expect(body["mentions"]).toEqual([{ name: "Raj" }]);
      return markerAddResponse(m, "V2");
    });

    const store = createMarkerOpStore({ request });
    await store.submit(
      WS,
      PATH,
      {
        kind: "addQuestion",
        anchor: { quote: "ship by Q3", spliceByteOffset: 0 },
        prompt: "Which quarter?",
        options: ["Q3", "Q4"],
        assignedTo: { name: "Dana", principalId: "p-dana" },
        mentions: [{ name: "Raj" }],
      },
      BASE
    );
    expect(store.getState().status).toBe("succeeded");
  });

  it("omits an empty options array rather than sending options:[]", async () => {
    const m = marker({ id: "q-3", type: "question" });
    const request = makeRequestFn(async (_path, init) => {
      const body = JSON.parse((init?.body as string) ?? "{}") as Record<string, unknown>;
      expect(body["payload"]).toEqual({ prompt: "Why?" });
      return markerAddResponse(m, "V2");
    });
    const store = createMarkerOpStore({ request });
    await store.submit(
      WS,
      PATH,
      {
        kind: "addQuestion",
        anchor: { quote: "x", spliceByteOffset: 0 },
        prompt: "Why?",
        options: [],
        mentions: [],
      },
      BASE
    );
    expect(store.getState().status).toBe("succeeded");
  });
});

describe("submit addQuestion with a requirement (Phase 4)", () => {
  for (const requires of ["human", "addressee"] as const) {
    it(`sends requires:"${requires}" at the top level when set`, async () => {
      const m = marker({ id: "q-r", type: "question" });
      const seen: { body: Record<string, unknown> } = { body: {} };
      const request = makeRequestFn(async (_path, init) => {
        seen.body = JSON.parse((init?.body as string) ?? "{}") as Record<string, unknown>;
        return markerAddResponse(m, "V2");
      });
      const store = createMarkerOpStore({ request });
      await store.submit(
        WS,
        PATH,
        {
          kind: "addQuestion",
          anchor: { quote: "x", spliceByteOffset: 0 },
          prompt: "Ship it?",
          assignedTo: { name: "Dana", principalId: "p-dana" },
          requires,
        },
        BASE
      );
      expect(store.getState().status).toBe("succeeded");
      expect(seen.body["requires"]).toBe(requires);
      // Never inside the payload.
      expect((seen.body["payload"] as Record<string, unknown>)["requires"]).toBeUndefined();
    });
  }
});

describe("submit answer (#250 D2)", () => {
  it("PATCHes addReply AND status:'resolved' in ONE body", async () => {
    const m = marker({ id: "q-1", type: "question", status: "resolved" });
    const request = makeRequestFn(async (path, init) => {
      expect(path).toContain("/markers/q-1");
      const body = JSON.parse((init?.body as string) ?? "{}") as Record<string, unknown>;
      expect(body["baseVersionId"]).toBe(BASE);
      expect(body["addReply"]).toEqual({ text: "Q4." });
      expect(body["status"]).toBe("resolved");
      return markerPatchResponse(m, "V2");
    });

    const store = createMarkerOpStore({ request });
    await store.submit(WS, PATH, { kind: "answer", markerId: "q-1", text: "Q4." }, BASE);

    expect((request.mock.calls[0]![1] as RequestInit).method).toBe("PATCH");
    expect(store.getState().status).toBe("succeeded");
  });

  it("nests mentions inside addReply, exactly as a plain reply does", async () => {
    const m = marker({ id: "q-1", type: "question", status: "resolved" });
    const request = makeRequestFn(async (_path, init) => {
      const body = JSON.parse((init?.body as string) ?? "{}") as { addReply: Record<string, unknown> };
      expect(body.addReply["mentions"]).toEqual([{ name: "Dana" }]);
      return markerPatchResponse(m, "V2");
    });
    const store = createMarkerOpStore({ request });
    await store.submit(
      WS,
      PATH,
      { kind: "answer", markerId: "q-1", text: "Q4.", mentions: [{ name: "Dana" }] },
      BASE
    );
    expect(store.getState().status).toBe("succeeded");
  });
});

describe("submit reopen (#250 D2)", () => {
  it("PATCHes {baseVersionId, status:'open'} and never an addReply", async () => {
    const m = marker({ id: "q-1", type: "question", status: "open" });
    const request = makeRequestFn(async (path, init) => {
      expect(path).toContain("/markers/q-1");
      const body = JSON.parse((init?.body as string) ?? "{}") as Record<string, unknown>;
      expect(body["status"]).toBe("open");
      expect(body["addReply"]).toBeUndefined();
      return markerPatchResponse(m, "V2");
    });

    const store = createMarkerOpStore({ request });
    await store.submit(WS, PATH, { kind: "reopen", markerId: "q-1" }, BASE);
    expect(store.getState().status).toBe("succeeded");
  });
});

// ---------------------------------------------------------------------------
// Issue #451: type-over save — keepalive POST, the created marker's id on the
// succeeded state, and the suggestionNote PATCH the type-over strip sends.
// ---------------------------------------------------------------------------

describe("issue #451: type-over keepalive, markerId, suggestionNote", () => {
  const suggestion = (): Parameters<typeof marker>[0] => ({
    type: "suggestion",
    id: "s-451",
    payload: { op: "replace", replacement: "clear consent" },
  });

  it("a type-over addSuggestion POST asks for keepalive; a composer suggestion does not", async () => {
    const request = makeRequestFn(async () => markerAddResponse(marker(suggestion()), "V1"));
    const store = createMarkerOpStore({ request });
    await store.submit(
      WS,
      PATH,
      {
        kind: "addSuggestion",
        anchor: { quote: "explicit opt-in", spliceByteOffset: 20 },
        payload: { op: "replace", replacement: "clear consent" },
        origin: "typeover",
      },
      BASE
    );
    await store.submit(
      WS,
      PATH,
      {
        kind: "addSuggestion",
        anchor: { quote: "explicit opt-in", spliceByteOffset: 20 },
        payload: { op: "replace", replacement: "clear consent" },
        note: "why",
      },
      "V1"
    );
    const inits = request.mock.calls.map((c) => c[1] as { keepalive?: boolean } | undefined);
    expect(inits[0]?.keepalive).toBe(true);
    expect(inits[1]?.keepalive).toBeUndefined();
  });

  it("a type-over too large for the keepalive body cap is sent without it (rather than refused by fetch)", async () => {
    const request = makeRequestFn(async () => markerAddResponse(marker(suggestion()), "V1"));
    const store = createMarkerOpStore({ request });
    await store.submit(
      WS,
      PATH,
      {
        kind: "addSuggestion",
        anchor: { quote: "explicit opt-in", spliceByteOffset: 20 },
        payload: { op: "replace", replacement: "x".repeat(70 * 1024) },
        origin: "typeover",
      },
      BASE
    );
    const init = request.mock.calls[0]![1] as { keepalive?: boolean } | undefined;
    expect(init?.keepalive).toBeUndefined();
  });

  it("the succeeded state carries the created marker's id", async () => {
    const store = createMarkerOpStore({ request: makeRequest(markerAddResponse(marker(suggestion()), "V1")) });
    await store.submit(
      WS,
      PATH,
      {
        kind: "addSuggestion",
        anchor: { quote: "explicit opt-in", spliceByteOffset: 20 },
        payload: { op: "replace", replacement: "clear consent" },
        origin: "typeover",
      },
      BASE
    );
    const state = store.getState();
    expect(state.status).toBe("succeeded");
    expect(state.status === "succeeded" ? state.markerId : null).toBe("s-451");
  });

  it("suggestionNote PATCHes the whole payload with the note as payload.text", async () => {
    const request = makeRequestFn(async () =>
      markerPatchResponse(marker({ ...suggestion(), payload: { op: "replace", replacement: "clear consent", text: "legal asked" } }), "V2")
    );
    const store = createMarkerOpStore({ request });
    await store.submit(
      WS,
      PATH,
      {
        kind: "suggestionNote",
        markerId: "s-451",
        payload: { op: "replace", replacement: "clear consent" },
        note: "legal asked",
      },
      "V1"
    );
    expect(request).toHaveBeenCalledTimes(1);
    const [url, init] = request.mock.calls[0]!;
    expect(url).toBe(markerPatchPath(WS, PATH, "s-451"));
    expect(init?.method).toBe("PATCH");
    expect(JSON.parse(String(init?.body))).toEqual({
      baseVersionId: "V1",
      payload: { op: "replace", replacement: "clear consent", text: "legal asked" },
    });
    const state = store.getState();
    expect(state.status).toBe("succeeded");
    expect(state.status === "succeeded" ? state.markerId : null).toBe("s-451");
  });

  it("a blank note omits payload.text (clearing it) and a delete payload carries no replacement", async () => {
    const request = makeRequestFn(async () =>
      markerPatchResponse(marker({ ...suggestion(), payload: { op: "delete" } }), "V2")
    );
    const store = createMarkerOpStore({ request });
    await store.submit(
      WS,
      PATH,
      { kind: "suggestionNote", markerId: "s-451", payload: { op: "delete" }, note: "   " },
      "V1"
    );
    expect(JSON.parse(String(request.mock.calls[0]![1]?.body))).toEqual({
      baseVersionId: "V1",
      payload: { op: "delete" },
    });
  });
});
