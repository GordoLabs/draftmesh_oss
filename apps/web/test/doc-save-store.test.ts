// @vitest-environment node
// Pure store tests — no DOM required.

import { describe, it, expect, vi, beforeEach } from "vitest";
import { gunzipSync } from "node:zlib";
import {
  createDocSaveStore,
  parseSaveBody,
  docSavePath,
} from "../src/workspaces/doc-save-store";
import type { DocSaveState } from "../src/workspaces/doc-save-store";
import type { DaemonRequest } from "../src/connection/connection-store";
import type { Telemetry, TelemetryTags } from "../src/connection/telemetry";
import {
  docSaveResponse,
  staleResponse,
  payloadTooLargeResponse,
  badRequestResponse,
  baseRequiredResponse,
  serverErrorResponse,
  installConsoleTokenSpy,
  TOKEN,
} from "./helpers";

// ---------------------------------------------------------------------------
// Telemetry recording stub
// ---------------------------------------------------------------------------

interface RecordedEvent {
  event: string;
  tags: TelemetryTags | undefined;
}

function makeTelemetry(): { telemetry: Telemetry; recorded: RecordedEvent[] } {
  const recorded: RecordedEvent[] = [];
  const telemetry: Telemetry = {
    emit(event, tags) {
      recorded.push({ event, tags: tags as TelemetryTags | undefined });
    },
  };
  return { telemetry, recorded };
}

// ---------------------------------------------------------------------------
// Helper: build a DaemonRequest stub from a Response factory
// ---------------------------------------------------------------------------

function stubRequest(factory: () => Response | Promise<Response>): DaemonRequest {
  return vi.fn<DaemonRequest>(async (_path, _init) => factory());
}

// ---------------------------------------------------------------------------
// Helper: capturing request that records the path and init
// ---------------------------------------------------------------------------

interface CapturedCall {
  path: string;
  method: string | undefined;
  body: string | undefined;
  headers: Record<string, string> | undefined;
}

function capturingRequest(factory: () => Response | Promise<Response>): {
  request: DaemonRequest;
  calls: CapturedCall[];
} {
  const calls: CapturedCall[] = [];
  const request: DaemonRequest = vi.fn<DaemonRequest>(async (path, init) => {
    calls.push({
      path,
      method: init?.method,
      body: typeof init?.body === "string" ? init.body : undefined,
      headers: init?.headers,
    });
    return factory();
  });
  return { request, calls };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("doc-save-store", () => {
  let recorded: RecordedEvent[];
  let telemetry: Telemetry;

  beforeEach(() => {
    const t = makeTelemetry();
    recorded = t.recorded;
    telemetry = t.telemetry;
  });

  it("negotiates gzip for a large ordinary save and keeps lifecycle saves plain", async () => {
    const sent: Array<{ body: string | Uint8Array<ArrayBuffer> | undefined; headers: Record<string, string> | undefined }> = [];
    const request: DaemonRequest = async (_path, init) => {
      sent.push({ body: init?.body, headers: init?.headers });
      return docSaveResponse(`V${sent.length}`);
    };
    const store = createDocSaveStore({ request, documentSaveGzip: true });
    const content = "long prose ".repeat(5_000);
    await store.save("ws", "long.md", content, "V0", "auto");
    expect(sent[0]?.headers?.["Content-Encoding"]).toBe("gzip");
    expect(sent[0]?.body).toBeInstanceOf(Uint8Array);
    expect(JSON.parse(gunzipSync(sent[0]!.body as Uint8Array).toString("utf8"))).toEqual({
      content,
      baseVersionId: "V0",
    });
    await store.save("ws", "long.md", `${content}!`, "V1", "hidden");
    expect(sent[1]?.headers?.["Content-Encoding"]).toBeUndefined();
    expect(typeof sent[1]?.body).toBe("string");
  });

  it("save PUTs content + baseVersionId and advances held version on 200", async () => {
    const { request, calls } = capturingRequest(() => docSaveResponse("V1"));
    const store = createDocSaveStore({ request, telemetry });

    await store.save("ws-1", "plan.md", "edited content", "V0");

    // Correct HTTP method, path, and body
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("PUT");
    expect(calls[0]!.path).toBe("/v1/workspaces/ws-1/docs/plan.md");
    expect(JSON.parse(calls[0]!.body ?? "{}")).toEqual({
      content: "edited content",
      baseVersionId: "V0",
    });
    expect(calls[0]!.headers?.["Content-Type"]).toBe("application/json");

    // State advances to saved with returned versionId
    const s = store.getState();
    expect(s.status).toBe("saved");
    if (s.status !== "saved") return;
    expect(s.versionId).toBe("V1");
    expect(s.ws).toBe("ws-1");
    expect(s.path).toBe("plan.md");

    // Telemetry: attempt then success with latencyMs
    const attempt = recorded.find(
      (r) => r.event === "web.doc.save" && (r.tags as Record<string, unknown>)?.event === "attempt"
    );
    expect(attempt).toBeDefined();
    expect((attempt!.tags as Record<string, unknown>).ws).toBe("ws-1");

    const success = recorded.find(
      (r) => r.event === "web.doc.save" && (r.tags as Record<string, unknown>)?.event === "success"
    );
    expect(success).toBeDefined();
    expect(typeof (success!.tags as Record<string, unknown>).latencyMs).toBe("number");
  });

  it("412 precondition_failed → stale state, buffer preserved, editsPreserved telemetry", async () => {
    const request = stubRequest(() => staleResponse());
    const store = createDocSaveStore({ request, telemetry });

    await store.save("ws-1", "plan.md", "my edits", "V0");

    const s = store.getState();
    expect(s.status).toBe("stale");
    if (s.status !== "stale") return;
    expect(s.buffer).toBe("my edits");
    expect(s.failure.kind).toBe("envelope");
    if (s.failure.kind !== "envelope") return;
    expect(s.failure.envelope.code).toBe("precondition_failed");
    expect(s.failure.envelope.message).toBe("This document changed since you loaded it");

    const staleTelemetry = recorded.find(
      (r) => r.event === "web.doc.save" && (r.tags as Record<string, unknown>)?.event === "stale"
    );
    expect(staleTelemetry).toBeDefined();
    expect((staleTelemetry!.tags as Record<string, unknown>).editsPreserved).toBe(true);
    expect((staleTelemetry!.tags as Record<string, unknown>).ws).toBe("ws-1");
  });

  // #1582: the host's 412 now names who moved the document. The store keeps
  // the envelope verbatim, new fields and the host's sentence included, so the
  // desktop banner (which renders envelope.message) says it with no client code.
  it("412 carrying staleReason/currentVersionId/movedBy keeps the host's envelope verbatim (#1582)", async () => {
    const body = {
      code: "precondition_failed",
      action: "repull_reapply",
      retryable: false,
      message: "Maya Chen changed this document since you loaded it.",
      staleReason: "document_moved",
      currentVersionId: "V9",
      movedBy: { name: "Maya Chen", kind: "human", versionId: "V8", at: "2026-11-20T15:00:00.000Z" },
    };
    const request = stubRequest(
      () => new Response(JSON.stringify(body), { status: 412, headers: { "Content-Type": "application/json" } })
    );
    const store = createDocSaveStore({ request, telemetry });

    await store.save("ws-1", "plan.md", "my edits", "V0");

    const s = store.getState();
    expect(s.status).toBe("stale");
    if (s.status !== "stale" || s.failure.kind !== "envelope") throw new Error("expected a stale envelope");
    expect(s.buffer).toBe("my edits");
    expect(s.failure.envelope).toEqual(body);
  });

  it("413 payload_too_large → failed, buffer preserved, no version advance", async () => {
    const request = stubRequest(() => payloadTooLargeResponse(5));
    const store = createDocSaveStore({ request, telemetry });

    await store.save("ws-1", "plan.md", "huge content", "V0");

    const s = store.getState();
    expect(s.status).toBe("failed");
    if (s.status !== "failed") return;
    expect(s.buffer).toBe("huge content");
    expect(s.failure.kind).toBe("envelope");
    if (s.failure.kind !== "envelope") return;
    expect(s.failure.envelope.code).toBe("payload_too_large");
    expect(s.failure.envelope.message).toContain("limit");

    const errTelemetry = recorded.find(
      (r) => r.event === "web.doc.save" && (r.tags as Record<string, unknown>)?.event === "error"
    );
    expect(errTelemetry).toBeDefined();
    expect((errTelemetry!.tags as Record<string, unknown>).errorCode).toBe("payload_too_large");
    expect((errTelemetry!.tags as Record<string, unknown>).editsPreserved).toBe(true);
  });

  it("400 bad_request → failed envelope, NON-retryable, no 'saved locally' lie, buffer preserved", async () => {
    const request = stubRequest(() => badRequestResponse());
    const store = createDocSaveStore({ request, telemetry });

    await store.save("ws-1", "plan.md", "my edits", "V0");

    const s = store.getState();
    expect(s.status).toBe("failed");
    if (s.status !== "failed") return;
    expect(s.buffer).toBe("my edits");
    expect(s.failure.kind).toBe("envelope");
    if (s.failure.kind !== "envelope") return;
    // FG-002: a malformed/rejected request is permanent — never retryable, and
    // never claims the work was saved locally.
    expect(s.failure.envelope.retryable).toBe(false);
    expect(s.failure.envelope.code).toBe("bad_request");
    expect(s.failure.envelope.message.toLowerCase()).not.toContain("saved locally");
  });

  it("400 base_required → failed envelope, NON-retryable, re-pull message, buffer preserved (FG-002)", async () => {
    const request = stubRequest(() => baseRequiredResponse());
    const store = createDocSaveStore({ request, telemetry });

    await store.save("ws-1", "plan.md", "my edits", "");

    const s = store.getState();
    expect(s.status).toBe("failed");
    if (s.status !== "failed") return;
    // Edits are retained in the buffer (honest in-memory retain), never discarded.
    expect(s.buffer).toBe("my edits");
    expect(s.failure.kind).toBe("envelope");
    if (s.failure.kind !== "envelope") return;
    expect(s.failure.envelope.code).toBe("base_required");
    // Permanent contract violation: an agent obeying the contract must NOT retry-loop.
    expect(s.failure.envelope.retryable).toBe(false);
    // Honest message — never claims the work was saved.
    expect(s.failure.envelope.message.toLowerCase()).not.toContain("saved locally");
    // #1334 reworded the shared base_required copy: it names the missing base
    // and still tells the reader to re-read the latest version.
    expect(s.failure.envelope.message).toContain("Read the latest version");
  });

  it("500 server_error → failed envelope, buffer preserved", async () => {
    const request = stubRequest(() => serverErrorResponse());
    const store = createDocSaveStore({ request, telemetry });

    await store.save("ws-1", "plan.md", "my edits", "V0");

    const s = store.getState();
    expect(s.status).toBe("failed");
    if (s.status !== "failed") return;
    expect(s.buffer).toBe("my edits");
    expect(s.failure.kind).toBe("envelope");
    if (s.failure.kind !== "envelope") return;
    expect(s.failure.envelope.code).toBe("server_error");
  });

  it("transport failure → failed unreachable, buffer preserved, editsPreserved telemetry", async () => {
    const request: DaemonRequest = vi.fn<DaemonRequest>(async () => {
      throw new TypeError("network failure");
    });
    const store = createDocSaveStore({ request, telemetry });

    await store.save("ws-1", "plan.md", "my edits", "V0");

    const s = store.getState();
    expect(s.status).toBe("failed");
    if (s.status !== "failed") return;
    expect(s.failure.kind).toBe("unreachable");
    expect(s.buffer).toBe("my edits");

    const errTelemetry = recorded.find(
      (r) => r.event === "web.doc.save" && (r.tags as Record<string, unknown>)?.event === "error"
    );
    expect(errTelemetry).toBeDefined();
    expect((errTelemetry!.tags as Record<string, unknown>).errorCode).toBe("unreachable");
    expect((errTelemetry!.tags as Record<string, unknown>).editsPreserved).toBe(true);
  });

  it("unchanged content no-op → 200 same versionId, clean saved", async () => {
    const { request, calls } = capturingRequest(() => docSaveResponse("V0"));
    const store = createDocSaveStore({ request, telemetry });

    await store.save("ws-1", "plan.md", "same content", "V0");

    // Exactly one PUT issued
    expect(calls).toHaveLength(1);

    const s = store.getState();
    expect(s.status).toBe("saved");
    if (s.status !== "saved") return;
    // Same versionId as base (idempotent no-op)
    expect(s.versionId).toBe("V0");

    const errTelemetry = recorded.find(
      (r) => r.event === "web.doc.save" && (r.tags as Record<string, unknown>)?.event === "error"
    );
    expect(errTelemetry).toBeUndefined();
  });

  it("empty content saves normally", async () => {
    const { request, calls } = capturingRequest(() => docSaveResponse("V1"));
    const store = createDocSaveStore({ request, telemetry });

    await store.save("ws-1", "plan.md", "", "V0");

    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0]!.body ?? "{}")).toEqual({ content: "", baseVersionId: "V0" });

    const s = store.getState();
    expect(s.status).toBe("saved");
    if (s.status !== "saved") return;
    expect(s.versionId).toBe("V1");
  });

  it("two rapid saves never overlap — second queues follow-up after first completes", async () => {
    // Scenario: buffer="edits-1" save starts; before it resolves, save("edits-2") is
    // called. The second call must NOT fire a concurrent PUT (no overlapping stale base).
    // After the first resolves (V0→V1), a follow-up PUT must fire for "edits-2" using
    // the advanced base V1 (NOT the frozen V0 that was queued at pending-capture time).
    // Final state: saved with buffer="edits-2", V2.

    let resolveFirst!: (r: Response) => void;
    const firstPromise = new Promise<Response>((resolve) => {
      resolveFirst = resolve;
    });
    let resolveSecond!: (r: Response) => void;
    const secondPromise = new Promise<Response>((resolve) => {
      resolveSecond = resolve;
    });

    const capturedBodies: Array<{ content: string; baseVersionId: string }> = [];
    let callCount = 0;
    const request: DaemonRequest = vi.fn<DaemonRequest>(async (_path, init) => {
      callCount += 1;
      // Capture both content and baseVersionId so we can verify the follow-up uses
      // the advanced base (V1) rather than the stale pending base (V0).
      try {
        const parsed = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as { content?: string; baseVersionId?: string };
        capturedBodies.push({
          content: parsed.content ?? "",
          baseVersionId: parsed.baseVersionId ?? "",
        });
      } catch {
        capturedBodies.push({ content: "", baseVersionId: "" });
      }
      if (callCount === 1) return firstPromise;
      return secondPromise;
    });
    const store = createDocSaveStore({ request, telemetry });

    // Start two saves synchronously — second arrives while first is in flight.
    const first = store.save("ws-1", "plan.md", "edits-1", "V0");
    const second = store.save("ws-1", "plan.md", "edits-2", "V0");

    // Second call returns the same in-flight promise (no concurrent PUT).
    expect(first).toBe(second);

    // Only one PUT in flight at this point.
    expect(callCount).toBe(1);

    // Resolve the first save (V0 → V1).
    let drained = false;
    void first.then(() => { drained = true; });
    resolveFirst(docSaveResponse("V1"));
    // The follow-up fires after the first PUT, but the promise must remain
    // pending until its bytes are durable (an approval may await this chain).
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
    expect(drained).toBe(false);
    resolveSecond(docSaveResponse("V2"));
    await first;
    expect(drained).toBe(true);

    // Two total PUTs: one for "edits-1", one for "edits-2".
    expect(callCount).toBe(2);
    expect(capturedBodies[0]?.content).toBe("edits-1");
    expect(capturedBodies[0]?.baseVersionId).toBe("V0");
    // CRITICAL: the follow-up must use the advanced base V1 (not the frozen V0).
    // A real daemon enforcing optimistic concurrency would reject V0 as stale even
    // though no foreign edit occurred — producing a spurious 412.
    expect(capturedBodies[1]?.content).toBe("edits-2");
    expect(capturedBodies[1]?.baseVersionId).toBe("V1");

    // Final state: saved with the newer buffer.
    const s = store.getState();
    expect(s.status).toBe("saved");
    if (s.status !== "saved") return;
    expect(s.versionId).toBe("V2");
    expect(s.buffer).toBe("edits-2");
  });

  describe("#1479: a save of the bytes already in flight joins that save", () => {
    function heldRequests(): {
      request: DaemonRequest;
      bodies: string[];
      resolveNext: (r: Response) => void;
    } {
      const bodies: string[] = [];
      const resolvers: Array<(r: Response) => void> = [];
      const request: DaemonRequest = vi.fn<DaemonRequest>(async (_path, init) => {
        const parsed = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as { content?: string };
        bodies.push(parsed.content ?? "");
        return new Promise<Response>((resolve) => resolvers.push(resolve));
      });
      return {
        request,
        bodies,
        resolveNext: (r) => {
          const next = resolvers.shift();
          if (!next) throw new Error("no PUT is waiting");
          next(r);
        },
      };
    }

    it("the same bytes again: one PUT, the same promise, saved once", async () => {
      const held = heldRequests();
      const store = createDocSaveStore({ request: held.request, telemetry });
      const first = store.save("ws-1", "plan.md", "edits-1", "V0", "auto");
      const again = store.save("ws-1", "plan.md", "edits-1", "V0", "surface_switch");
      expect(again).toBe(first);
      held.resolveNext(docSaveResponse("V1"));
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      expect(held.bodies).toEqual(["edits-1"]);
      await again;
      const s = store.getState();
      expect(s.status === "saved" && s.versionId).toBe("V1");
    });

    it("different bytes queued, then the in-flight bytes again: the newest bytes are in flight, nothing more is PUT", async () => {
      const held = heldRequests();
      const store = createDocSaveStore({ request: held.request, telemetry });
      const first = store.save("ws-1", "plan.md", "edits-1", "V0");
      void store.save("ws-1", "plan.md", "edits-2", "V0");
      void store.save("ws-1", "plan.md", "edits-1", "V0");
      held.resolveNext(docSaveResponse("V1"));
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      expect(held.bodies).toEqual(["edits-1"]);
      await first;
      const s = store.getState();
      expect(s.status === "saved" && s.buffer).toBe("edits-1");
    });

    it("the same bytes of another document still queue", async () => {
      const held = heldRequests();
      const store = createDocSaveStore({ request: held.request, telemetry });
      const first = store.save("ws-1", "plan.md", "same", "V0");
      void store.save("ws-1", "other.md", "same", "V0");
      held.resolveNext(docSaveResponse("V1"));
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      expect(held.bodies).toEqual(["same", "same"]);
      held.resolveNext(docSaveResponse("V2"));
      await first;
    });

    it("the same bytes as a follow-up already in flight join that follow-up", async () => {
      const held = heldRequests();
      const store = createDocSaveStore({ request: held.request, telemetry });
      const first = store.save("ws-1", "plan.md", "edits-1", "V0");
      void store.save("ws-1", "plan.md", "edits-2", "V0");
      held.resolveNext(docSaveResponse("V1"));
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      expect(held.bodies).toEqual(["edits-1", "edits-2"]);
      void store.save("ws-1", "plan.md", "edits-2", "V1");
      held.resolveNext(docSaveResponse("V2"));
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      expect(held.bodies).toEqual(["edits-1", "edits-2"]);
      await first;
    });
  });

  it("saved state carries the committed buffer, not the live buffer", async () => {
    // Verifies the binding-invariant fix: the `saved` state must record which bytes
    // were actually PUT so the component can set lastSaved accurately.
    const { request, calls } = capturingRequest(() => docSaveResponse("V1"));
    const store = createDocSaveStore({ request, telemetry });

    await store.save("ws-1", "plan.md", "committed bytes", "V0");

    const s = store.getState();
    expect(s.status).toBe("saved");
    if (s.status !== "saved") return;
    expect(s.buffer).toBe("committed bytes");
    // PUT body also matches.
    expect(JSON.parse(calls[0]!.body ?? "{}").content).toBe("committed bytes");
  });

  it("saved state carries the daemon-reported contentHash (AC4 live gap: staleness must refresh after autosave)", async () => {
    const { request } = capturingRequest(() => docSaveResponse("V1", "sha256:new-hash"));
    const store = createDocSaveStore({ request, telemetry });

    await store.save("ws-1", "plan.md", "edited prose", "V0");

    const s = store.getState();
    expect(s.status).toBe("saved");
    if (s.status !== "saved") return;
    expect(s.contentHash).toBe("sha256:new-hash");
  });

  it("saved state defaults contentHash to \"\" when an older daemon omits it from the PUT response", async () => {
    const { request } = capturingRequest(() => docSaveResponse("V1"));
    const store = createDocSaveStore({ request, telemetry });

    await store.save("ws-1", "plan.md", "edited prose", "V0");

    const s = store.getState();
    expect(s.status).toBe("saved");
    if (s.status !== "saved") return;
    expect(s.contentHash).toBe("");
  });

  it("reset() drops a late save response (doc-switch mid-save)", async () => {
    let resolveRequest!: (r: Response) => void;
    const requestPromise = new Promise<Response>((resolve) => {
      resolveRequest = resolve;
    });

    const request: DaemonRequest = vi.fn<DaemonRequest>(async () => requestPromise);
    const store = createDocSaveStore({ request, telemetry });

    // Start a save but don't await it yet
    const savePromise = store.save("ws-1", "plan.md", "my edits", "V0");

    // Simulate doc-switch: reset before the save resolves
    store.reset();

    // Verify we're back to idle after reset
    expect(store.getState().status).toBe("idle");

    // Now resolve the in-flight request
    resolveRequest(docSaveResponse("V1"));
    await savePromise;

    // State must remain idle — late response dropped on generation check
    expect(store.getState().status).toBe("idle");

    // No "saved" or "stale" bleed
    const postResetEvents = recorded.filter(
      (r) =>
        r.event === "web.doc.save" &&
        ((r.tags as Record<string, unknown>)?.event === "success" ||
          (r.tags as Record<string, unknown>)?.event === "stale")
    );
    expect(postResetEvents).toHaveLength(0);
  });

  it("a save queued while one is in flight is still PUT after reset() (leaving-doc navigation durability)", async () => {
    let resolveFirst!: (r: Response) => void;
    const firstPromise = new Promise<Response>((resolve) => {
      resolveFirst = resolve;
    });

    let callCount = 0;
    const capturedBodies: Array<{ content: string; baseVersionId: string }> = [];
    const request: DaemonRequest = vi.fn<DaemonRequest>(async (_path, init) => {
      callCount += 1;
      try {
        const parsed = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
          content?: string;
          baseVersionId?: string;
        };
        capturedBodies.push({
          content: parsed.content ?? "",
          baseVersionId: parsed.baseVersionId ?? "",
        });
      } catch {
        capturedBodies.push({ content: "", baseVersionId: "" });
      }
      if (callCount === 1) return firstPromise;
      return docSaveResponse("V2");
    });
    const store = createDocSaveStore({ request, telemetry });

    // save(v1) → PUT1 in flight.
    void store.save("ws-1", "plan.md", "v1", "V0");
    expect(callCount).toBe(1);

    // save(v2) queues — no second PUT fires while the first is in flight.
    void store.save("ws-1", "plan.md", "v2", "V0");
    expect(callCount).toBe(1);

    // Doc-switch: reset() before PUT1 resolves.
    store.reset();
    expect(store.getState().status).toBe("idle");

    // Resolve PUT1 with 200.
    resolveFirst(docSaveResponse("V1"));
    await new Promise<void>((resolve) => setTimeout(resolve, 10));

    // The leaving doc's queued bytes were still durably PUT, rebased onto the
    // version PUT1 advanced to.
    expect(callCount).toBe(2);
    expect(capturedBodies[1]).toEqual({ content: "v2", baseVersionId: "V1" });

    // The detached flush must not resurrect UI state for the (now idle) new epoch.
    expect(store.getState().status).toBe("idle");
  });

  it("reset() then a fresh save on another doc is not clobbered by the leaving doc's resolving chain", async () => {
    let resolveA!: (r: Response) => void;
    const aPromise = new Promise<Response>((resolve) => {
      resolveA = resolve;
    });
    let resolveB!: (r: Response) => void;
    const bPromise = new Promise<Response>((resolve) => {
      resolveB = resolve;
    });

    let callCount = 0;
    const capturedBodies: Array<{ content: string; baseVersionId: string }> = [];
    const request: DaemonRequest = vi.fn<DaemonRequest>(async (_path, init) => {
      callCount += 1;
      try {
        const parsed = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
          content?: string;
          baseVersionId?: string;
        };
        capturedBodies.push({
          content: parsed.content ?? "",
          baseVersionId: parsed.baseVersionId ?? "",
        });
      } catch {
        capturedBodies.push({ content: "", baseVersionId: "" });
      }
      if (callCount === 1) return aPromise;
      if (callCount === 2) return bPromise;
      return docSaveResponse("VB2");
    });
    const store = createDocSaveStore({ request, telemetry });

    // Doc A save starts, in flight.
    void store.save("ws-1", "docA.md", "a-edits", "V0");
    expect(callCount).toBe(1);

    // Doc switch away from A.
    store.reset();
    expect(store.getState().status).toBe("idle");

    // Doc B save starts — its own PUT.
    void store.save("ws-1", "docB.md", "b-edits", "V0");
    expect(callCount).toBe(2);

    // Resolve A's PUT after B's save has already started.
    resolveA(docSaveResponse("VA1"));
    await new Promise<void>((resolve) => setTimeout(resolve, 10));

    // A's late resolution must not touch B's in-flight state or issue a spurious PUT.
    expect(callCount).toBe(2);
    const sMid = store.getState();
    expect(sMid.status).toBe("saving");
    if (sMid.status === "saving") {
      expect(sMid.path).toBe("docB.md");
    }

    // A THIRD save lands on doc B while B's first PUT (call 2) is still in
    // flight. This is the real double-PUT clobber the leaving doc's settling
    // chain must not cause: if A's detached settle wrongly nulled the
    // module's inflight/currentSlot (rather than being gated on its own,
    // stale generation), this call would see inflight === null and fire an
    // overlapping second PUT for B right now — before B's first PUT has even
    // resolved. It must instead coalesce into B's still-intact dedup slot.
    void store.save("ws-1", "docB.md", "b-edits-v2", "V0");
    expect(callCount).toBe(2);

    // Now resolve B's first PUT — it must settle normally, and the queued
    // third save must fire as exactly ONE follow-up PUT, rebased onto the
    // version B's first PUT advanced to (not the frozen V0 the third save
    // was queued with).
    resolveB(docSaveResponse("VB1"));
    await new Promise<void>((resolve) => setTimeout(resolve, 10));

    expect(callCount).toBe(3);
    expect(capturedBodies[2]).toEqual({ content: "b-edits-v2", baseVersionId: "VB1" });

    const s = store.getState();
    expect(s.status).toBe("saved");
    if (s.status !== "saved") return;
    expect(s.path).toBe("docB.md");
    expect(s.versionId).toBe("VB2");
    expect(s.buffer).toBe("b-edits-v2");
    expect(callCount).toBe(3);
  });

  it("a queued follow-up is NOT re-fired over a base the leaving save could not advance", async () => {
    let resolveFirst!: (r: Response) => void;
    const firstPromise = new Promise<Response>((resolve) => {
      resolveFirst = resolve;
    });

    let callCount = 0;
    const request: DaemonRequest = vi.fn<DaemonRequest>(async () => {
      callCount += 1;
      return firstPromise;
    });
    const store = createDocSaveStore({ request, telemetry });

    // save(v1) → PUT1 in flight.
    void store.save("ws-1", "plan.md", "v1", "V0");
    expect(callCount).toBe(1);

    // save(v2) queues.
    void store.save("ws-1", "plan.md", "v2", "V0");
    expect(callCount).toBe(1);

    // Doc-switch: reset() before PUT1 resolves.
    store.reset();
    expect(store.getState().status).toBe("idle");

    // Resolve PUT1 with a 412 precondition_failed — the leaving save could not advance.
    resolveFirst(staleResponse());
    await new Promise<void>((resolve) => setTimeout(resolve, 10));

    // No 412 loop, no re-PUT, no UI bleed: the queued follow-up is dropped rather
    // than retried over a base the daemon already rejected.
    expect(callCount).toBe(1);
    expect(store.getState().status).toBe("idle");
  });

  it("docSavePath encodes each segment", () => {
    expect(docSavePath("ws a", "dir/plan v2.md")).toBe(
      "/v1/workspaces/ws%20a/docs/dir/plan%20v2.md"
    );
    expect(docSavePath("my-ws", "simple.md")).toBe("/v1/workspaces/my-ws/docs/simple.md");
  });

  it("parseSaveBody rejects non-string versionId; accepts string", () => {
    expect(parseSaveBody(null)).toBeNull();
    expect(parseSaveBody({})).toBeNull();
    expect(parseSaveBody({ versionId: 42 })).toBeNull();
    expect(parseSaveBody({ versionId: true })).toBeNull();
    expect(parseSaveBody({ versionId: "" })).toEqual({ versionId: "", contentHash: "" });
    expect(parseSaveBody({ versionId: "abc123" })).toEqual({ versionId: "abc123", contentHash: "" });
  });

  // Issue #1102: the host re-stamped markers in the saved bytes; only a literal
  // `true` counts, and its absence leaves the body exactly as before.
  it("parseSaveBody carries restamped only when the host sends true", () => {
    expect(parseSaveBody({ versionId: "V1", contentHash: "h", restamped: true })).toEqual({
      versionId: "V1",
      contentHash: "h",
      restamped: true,
    });
    expect(parseSaveBody({ versionId: "V1", contentHash: "h", restamped: "yes" })).toEqual({ versionId: "V1", contentHash: "h" });
    expect(parseSaveBody({ versionId: "V1", contentHash: "h" })).toEqual({ versionId: "V1", contentHash: "h" });
  });

  // Issue #1295: the host moved table-row comment anchors on this save. Only
  // items with a string markerId survive; an empty or malformed field is omitted.
  it("parseSaveBody carries reanchoredMarkers only when well-formed", () => {
    const moved = { markerId: "m1", type: "comment", from: "| a | 1 |", to: "| a | 2 |" };
    expect(parseSaveBody({ versionId: "V1", contentHash: "h", reanchoredMarkers: [moved] })).toEqual({
      versionId: "V1",
      contentHash: "h",
      reanchoredMarkers: [moved],
    });
    // Malformed items are dropped; non-string optional fields are dropped from a kept item.
    expect(
      parseSaveBody({
        versionId: "V1",
        contentHash: "h",
        reanchoredMarkers: [null, "m2", { markerId: 7 }, { type: "comment" }, { markerId: "m3", type: 4, from: "x" }],
      })
    ).toEqual({ versionId: "V1", contentHash: "h", reanchoredMarkers: [{ markerId: "m3", from: "x" }] });
    // Empty, all-malformed or non-array: the field is omitted.
    expect(parseSaveBody({ versionId: "V1", contentHash: "h", reanchoredMarkers: [] })).toEqual({ versionId: "V1", contentHash: "h" });
    expect(parseSaveBody({ versionId: "V1", contentHash: "h", reanchoredMarkers: [{ markerId: 1 }] })).toEqual({ versionId: "V1", contentHash: "h" });
    expect(parseSaveBody({ versionId: "V1", contentHash: "h", reanchoredMarkers: { markerId: "m1" } })).toEqual({ versionId: "V1", contentHash: "h" });
    // Beside restamped, both are carried.
    expect(parseSaveBody({ versionId: "V1", contentHash: "h", restamped: true, reanchoredMarkers: [{ markerId: "m1" }] })).toEqual({
      versionId: "V1",
      contentHash: "h",
      restamped: true,
      reanchoredMarkers: [{ markerId: "m1" }],
    });
  });

  it("saved state carries reanchoredMarkers from the PUT response, and omits it when absent", async () => {
    const moved = { markerId: "m1", type: "comment", from: "| a | 1 |", to: "| a | 2 |" };
    const request = stubRequest(
      () =>
        new Response(JSON.stringify({ versionId: "V1", contentHash: "h", reanchoredMarkers: [moved] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
    );
    const store = createDocSaveStore({ request, telemetry });
    await store.save("ws-1", "plan.md", "edited", "V0");
    const s = store.getState();
    expect(s.status).toBe("saved");
    if (s.status !== "saved") return;
    expect(s.reanchoredMarkers).toEqual([moved]);

    const plain = createDocSaveStore({ request: stubRequest(() => docSaveResponse("V2")), telemetry });
    await plain.save("ws-1", "plan.md", "edited", "V1");
    const p = plain.getState();
    expect(p.status).toBe("saved");
    if (p.status !== "saved") return;
    expect("reanchoredMarkers" in p).toBe(false);
  });

  it("parseSaveBody parses contentHash leniently: string passes through, missing/mistyped defaults to \"\" (AC4 live gap)", () => {
    expect(parseSaveBody({ versionId: "V1", contentHash: "sha256:abc" })).toEqual({
      versionId: "V1",
      contentHash: "sha256:abc",
    });
    // Missing contentHash (older daemon) — leniently defaults, does not reject the whole body.
    expect(parseSaveBody({ versionId: "V1" })).toEqual({ versionId: "V1", contentHash: "" });
    // Mistyped contentHash — same leniency as doc-read-store's parseDocReadBody.
    expect(parseSaveBody({ versionId: "V1", contentHash: 42 })).toEqual({
      versionId: "V1",
      contentHash: "",
    });
  });

  it("never leaks token in console", async () => {
    const { assertNoToken } = installConsoleTokenSpy(TOKEN);

    // Stub a request that would log the token if miscoded
    const request: DaemonRequest = vi.fn<DaemonRequest>(async (_path, init) => {
      // Intentionally surface init to a console.log to test that the token
      // (which comes from outside the store) never appears in store log output.
      // The store itself never receives the token — this test verifies the store
      // emits nothing containing the sentinel TOKEN value from the test suite.
      void init;
      return docSaveResponse("V1");
    });
    const store = createDocSaveStore({ request, telemetry });

    await store.save("ws-1", "plan.md", "content", "V0");

    // Trigger a 412 as well to cover the stale path
    const staleRequest = stubRequest(() => staleResponse());
    const staleStore = createDocSaveStore({ request: staleRequest, telemetry });
    await staleStore.save("ws-1", "plan.md", "content", "V0");

    assertNoToken();
  });
});
