// Typeover-drain fix: unit coverage for `completeDetachedSuggestions` —
// the doc-switch/unmount out-of-band completion path for suggest-flush
// descriptors whose controller session already ended. Mocks the raw
// `DaemonRequest` directly (no MarkerOpStore/DocReadStore involved — this
// module deliberately bypasses both, per its own doc comment).
import { describe, expect, it, vi } from "vitest";
import type { DaemonRequest } from "../src/connection/connection-store";
import type { Telemetry, TelemetryTags, WebTelemetryEvent } from "../src/connection/telemetry";
import type { SuggestPayloadDescriptor } from "../src/editor/pm/pm-suggest-payload";
import { docReadPath } from "../src/workspaces/doc-read-store";
import { markerOpPath } from "../src/workspaces/marker-op-store";
import { completeDetachedSuggestions } from "../src/workspaces/suggest-detached-complete";
import { docReadResponse, markerAddResponse, marker } from "./helpers";

function recordingTelemetry(): {
  telemetry: Telemetry;
  events: { event: WebTelemetryEvent; tags?: TelemetryTags }[];
} {
  const events: { event: WebTelemetryEvent; tags?: TelemetryTags }[] = [];
  return {
    telemetry: {
      emit(event, tags) {
        events.push({ event, tags: tags as TelemetryTags | undefined });
      },
    },
    events,
  };
}

describe("completeDetachedSuggestions", () => {
  it("a failed POST for the first descriptor does not stop the second — each descriptor is independent, best-effort, no retries", async () => {
    const ws = "ws-1";
    const path = "doc.md";
    const { telemetry, events } = recordingTelemetry();

    const d1: SuggestPayloadDescriptor = {
      op: "insert",
      anchor: "Hello ",
      replacement: "ONE ",
      spliceByteOffset: 6,
      blockFallback: false,
    };
    const d2: SuggestPayloadDescriptor = {
      op: "insert",
      anchor: "Goodbye ",
      replacement: "TWO ",
      spliceByteOffset: 20,
      blockFallback: false,
    };

    let postCount = 0;
    const getCalls: string[] = [];
    const postBodies: Record<string, unknown>[] = [];
    const request: DaemonRequest = vi.fn(async (p: string, init?: { body?: string }) => {
      if (p === docReadPath(ws, path)) {
        getCalls.push(p);
        return docReadResponse({ content: "hi", versionId: `V${getCalls.length}` });
      }
      if (p === markerOpPath(ws, path)) {
        postCount += 1;
        postBodies.push(JSON.parse(init?.body as string) as Record<string, unknown>);
        if (postCount === 1) {
          return new Response(
            JSON.stringify({ code: "server_error", action: "retry", message: "boom", retryable: true }),
            { status: 500, headers: { "Content-Type": "application/json" } }
          );
        }
        return markerAddResponse(marker({ id: "m2" }), "V-post2");
      }
      throw new Error(`unexpected request path: ${p}`);
    }) as unknown as DaemonRequest;

    await expect(completeDetachedSuggestions(request, ws, path, [d1, d2], telemetry)).resolves.toBeUndefined();

    // One refresh GET per descriptor — each gets its own fresh base.
    expect(getCalls.length).toBe(2);
    // Both descriptors were attempted despite the first's 500 — no early exit.
    expect(postCount).toBe(2);
    expect(postBodies[1]).toMatchObject({
      type: "suggestion",
      anchor: { quote: "Goodbye ", spliceByteOffset: 20 },
      payload: { op: "insert", replacement: "TWO " },
    });

    const failures = events.filter((e) => e.event === "web.suggest.flush_detached_failed");
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ event: "web.suggest.flush_detached_failed", tags: { stage: "post" } });
  });

  it("a refresh GET failure for a descriptor is telemetered as stage 'read' and the loop continues", async () => {
    const ws = "ws-1";
    const path = "doc.md";
    const { telemetry, events } = recordingTelemetry();

    const d1: SuggestPayloadDescriptor = {
      op: "delete",
      anchor: "removed text",
      spliceByteOffset: 12,
      blockFallback: false,
    };
    const d2: SuggestPayloadDescriptor = {
      op: "insert",
      anchor: "second ",
      replacement: "TWO ",
      spliceByteOffset: 30,
      blockFallback: false,
    };

    let getCount = 0;
    let postCount = 0;
    const postBodies: Record<string, unknown>[] = [];
    const request: DaemonRequest = vi.fn(async (p: string, init?: { body?: string }) => {
      if (p === docReadPath(ws, path)) {
        getCount += 1;
        if (getCount === 1) {
          return new Response(
            JSON.stringify({ code: "server_error", action: "retry", message: "boom", retryable: true }),
            { status: 500, headers: { "Content-Type": "application/json" } }
          );
        }
        return docReadResponse({ content: "hi", versionId: "V2" });
      }
      if (p === markerOpPath(ws, path)) {
        postCount += 1;
        postBodies.push(JSON.parse(init?.body as string) as Record<string, unknown>);
        return markerAddResponse(marker({ id: "m2" }), "V-post2");
      }
      throw new Error(`unexpected request path: ${p}`);
    }) as unknown as DaemonRequest;

    await completeDetachedSuggestions(request, ws, path, [d1, d2], telemetry);

    // The first descriptor's GET failed — no POST was attempted for it.
    expect(postCount).toBe(1);
    expect(postBodies[0]).toMatchObject({ payload: { op: "insert", replacement: "TWO " } });

    const failures = events.filter((e) => e.event === "web.suggest.flush_detached_failed");
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ event: "web.suggest.flush_detached_failed", tags: { stage: "read" } });
  });

  it("a 412 on the suggestion POST retries exactly once — re-GET for a fresh base, re-POST succeeds, no failure telemetry", async () => {
    const ws = "ws-1";
    const path = "doc.md";
    const { telemetry, events } = recordingTelemetry();

    const d1: SuggestPayloadDescriptor = {
      op: "insert",
      anchor: "Hello ",
      replacement: "ONE ",
      spliceByteOffset: 6,
      blockFallback: false,
    };

    let getCount = 0;
    let postCount = 0;
    const postBodies: Record<string, unknown>[] = [];
    const request: DaemonRequest = vi.fn(async (p: string, init?: { body?: string }) => {
      if (p === docReadPath(ws, path)) {
        getCount += 1;
        return docReadResponse({ content: "hi", versionId: `V${getCount}` });
      }
      if (p === markerOpPath(ws, path)) {
        postCount += 1;
        postBodies.push(JSON.parse(init?.body as string) as Record<string, unknown>);
        if (postCount === 1) {
          return new Response(
            JSON.stringify({ code: "precondition_failed", action: "reload", message: "stale", retryable: false }),
            { status: 412, headers: { "Content-Type": "application/json" } }
          );
        }
        return markerAddResponse(marker({ id: "m1" }), "V-post2");
      }
      throw new Error(`unexpected request path: ${p}`);
    }) as unknown as DaemonRequest;

    await completeDetachedSuggestions(request, ws, path, [d1], telemetry);

    // One GET for the initial base, one more for the 412 retry's re-sync.
    expect(getCount).toBe(2);
    // The first POST 412'd, so the retry POSTs against the SECOND (fresh) GET's versionId.
    expect(postCount).toBe(2);
    expect(postBodies[1]).toMatchObject({ baseVersionId: "V2" });

    const failures = events.filter((e) => e.event === "web.suggest.flush_detached_failed");
    expect(failures).toHaveLength(0);
  });

  it("a 412 on the retry POST too is a bounded, telemetered drop — no unbounded retry loop", async () => {
    const ws = "ws-1";
    const path = "doc.md";
    const { telemetry, events } = recordingTelemetry();

    const d1: SuggestPayloadDescriptor = {
      op: "insert",
      anchor: "Hello ",
      replacement: "ONE ",
      spliceByteOffset: 6,
      blockFallback: false,
    };

    let getCount = 0;
    let postCount = 0;
    const request: DaemonRequest = vi.fn(async (p: string) => {
      if (p === docReadPath(ws, path)) {
        getCount += 1;
        return docReadResponse({ content: "hi", versionId: `V${getCount}` });
      }
      if (p === markerOpPath(ws, path)) {
        postCount += 1;
        return new Response(
          JSON.stringify({ code: "precondition_failed", action: "reload", message: "stale", retryable: false }),
          { status: 412, headers: { "Content-Type": "application/json" } }
        );
      }
      throw new Error(`unexpected request path: ${p}`);
    }) as unknown as DaemonRequest;

    await completeDetachedSuggestions(request, ws, path, [d1], telemetry);

    // Bounded: exactly one retry attempt (two GETs, two POSTs), not an
    // unbounded retry loop.
    expect(getCount).toBe(2);
    expect(postCount).toBe(2);

    const failures = events.filter((e) => e.event === "web.suggest.flush_detached_failed");
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ event: "web.suggest.flush_detached_failed", tags: { stage: "post" } });
  });

  it("pins baseVersionId from the fresh GET, cache: 'no-store' on the GET, and the 'network' stage on a fetch throw", async () => {
    const ws = "ws-1";
    const path = "doc.md";
    const { telemetry, events } = recordingTelemetry();

    const d1: SuggestPayloadDescriptor = {
      op: "insert",
      anchor: "Hello ",
      replacement: "ONE ",
      spliceByteOffset: 6,
      blockFallback: false,
    };
    const d2: SuggestPayloadDescriptor = {
      op: "delete",
      anchor: "Goodbye ",
      spliceByteOffset: 20,
      blockFallback: false,
    };

    const getInits: (RequestInit | undefined)[] = [];
    const postBodies: Record<string, unknown>[] = [];
    let getCount = 0;
    const request: DaemonRequest = vi.fn(async (p: string, init?: RequestInit & { body?: string }) => {
      if (p === docReadPath(ws, path)) {
        getCount += 1;
        getInits.push(init);
        if (getCount === 1) return docReadResponse({ content: "hi", versionId: "V1" });
        // The second descriptor's own fresh GET throws — pins the "network" stage.
        throw new Error("simulated network failure");
      }
      if (p === markerOpPath(ws, path)) {
        postBodies.push(JSON.parse(init?.body as string) as Record<string, unknown>);
        return markerAddResponse(marker({ id: "m1" }), "V-post");
      }
      throw new Error(`unexpected request path: ${p}`);
    }) as unknown as DaemonRequest;

    await completeDetachedSuggestions(request, ws, path, [d1, d2], telemetry);

    expect(getInits[0]).toMatchObject({ cache: "no-store" });
    expect(postBodies[0]).toMatchObject({ baseVersionId: "V1" });

    const failures = events.filter((e) => e.event === "web.suggest.flush_detached_failed");
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ event: "web.suggest.flush_detached_failed", tags: { stage: "network" } });
  });
});
