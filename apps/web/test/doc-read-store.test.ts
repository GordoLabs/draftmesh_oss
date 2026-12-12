// @vitest-environment node
// Pure store tests — no DOM required.

import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  createDocReadStore,
  parseDocReadBody,
  docReadPath,
  readImageUploadAllowedHeader,
  readAccessSourceHeader,
} from "../src/workspaces/doc-read-store";
import type { DocReadState } from "../src/workspaces/doc-read-store";
import type { DaemonRequest } from "../src/connection/connection-store";
import type { Telemetry } from "../src/connection/telemetry";
import type { TelemetryTags } from "../src/connection/telemetry";
import {
  docReadResponse,
  payloadTooLargeResponse,
  serverErrorResponse,
  notFoundResponse,
  marker,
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

function stubRequest(factory: () => Response): DaemonRequest {
  return vi.fn<DaemonRequest>(async (_path, _init) => factory());
}

// ---------------------------------------------------------------------------
// URL capture helper
// ---------------------------------------------------------------------------

function capturingRequest(factory: () => Response): {
  request: DaemonRequest;
  calledWith: string[];
} {
  const calledWith: string[] = [];
  const request: DaemonRequest = vi.fn<DaemonRequest>(async (path) => {
    calledWith.push(path);
    return factory();
  });
  return { request, calledWith };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("doc-read-store", () => {
  let recorded: RecordedEvent[];
  let telemetry: Telemetry;

  beforeEach(() => {
    const t = makeTelemetry();
    recorded = t.recorded;
    telemetry = t.telemetry;
  });

  it("open loads content/markers/versionId and emits open + render-success", async () => {
    const m = marker({ id: "c-1", status: "open" });
    const request = stubRequest(() =>
      docReadResponse({ content: "# Hello", markers: [m], versionId: "v-42", contentHash: "sha256:abc" })
    );
    const store = createDocReadStore({ request, telemetry });

    await store.open("ws-1", "plan.md");

    const s = store.getState();
    expect(s.status).toBe("loaded");
    if (s.status !== "loaded") return;
    expect(s.content).toBe("# Hello");
    expect(s.markers).toHaveLength(1);
    expect(s.versionId).toBe("v-42");
    expect(s.contentHash).toBe("sha256:abc");
    expect(s.ws).toBe("ws-1");
    expect(s.path).toBe("plan.md");

    const events = recorded.map((r) => r.event);
    expect(events).toContain("web.doc.view");
    const openTag = recorded.find((r) => r.event === "web.doc.view" && (r.tags as Record<string, unknown>)?.event === "open");
    expect(openTag).toBeDefined();
    const successTag = recorded.find((r) => r.event === "web.doc.view" && (r.tags as Record<string, unknown>)?.event === "render-success");
    expect(successTag).toBeDefined();
  });

  it("parseDocReadBody defaults missing status to 'open'", () => {
    const raw = {
      content: "text",
      markers: [
        {
          type: "comment",
          id: "c-1",
          author: "alice",
          replies: [],
          payload: { text: "hi" },
          spliceByteOffset: 5,
          // status intentionally absent
        },
      ],
      degradedCount: 0,
      duplicateIdCount: 0,
      versionId: "v-1",
    };
    const result = parseDocReadBody(raw);
    expect(result).not.toBeNull();
    const firstMarker = result!.markers[0];
    expect(firstMarker).toBeDefined();
    expect(firstMarker!.status).toBe("open");
  });

  it("parseDocReadBody defaults missing degradedCount/duplicateIdCount to 0", () => {
    const raw = {
      content: "text",
      markers: [],
      versionId: "v-1",
      // degradedCount and duplicateIdCount intentionally absent
    };
    const result = parseDocReadBody(raw);
    expect(result).not.toBeNull();
    expect(result!.degradedCount).toBe(0);
    expect(result!.duplicateIdCount).toBe(0);
  });

  it("malformed 200 body classifies as unreachable", async () => {
    const request: DaemonRequest = vi.fn<DaemonRequest>(async () =>
      new Response(JSON.stringify({ bad: "data" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );
    const store = createDocReadStore({ request, telemetry });
    await store.open("ws-1", "doc.md");

    const s = store.getState();
    expect(s.status).toBe("failed");
    if (s.status !== "failed") return;
    expect(s.failure.kind).toBe("unreachable");

    const errorTag = recorded.find(
      (r) => r.event === "web.doc.view" && (r.tags as Record<string, unknown>)?.event === "error-state-shown"
    );
    expect(errorTag).toBeDefined();
    expect((errorTag!.tags as Record<string, unknown>).errorCode).toBe("unreachable");
  });

  it("404 envelope classifies as { kind: 'envelope' } and emits error-state-shown with code not_found", async () => {
    const request = stubRequest(() => notFoundResponse());
    const store = createDocReadStore({ request, telemetry });
    await store.open("ws-1", "doc.md");

    const s = store.getState();
    expect(s.status).toBe("failed");
    if (s.status !== "failed") return;
    expect(s.failure.kind).toBe("envelope");
    if (s.failure.kind !== "envelope") return;
    expect(s.failure.envelope.code).toBe("not_found");

    const errorTag = recorded.find(
      (r) => r.event === "web.doc.view" && (r.tags as Record<string, unknown>)?.event === "error-state-shown"
    );
    expect(errorTag).toBeDefined();
    expect((errorTag!.tags as Record<string, unknown>).errorCode).toBe("not_found");
  });

  it("413 payload_too_large surfaces envelope verbatim, errorCode payload_too_large", async () => {
    const request = stubRequest(() => payloadTooLargeResponse(5));
    const store = createDocReadStore({ request, telemetry });
    await store.open("ws-1", "big.md");

    const s = store.getState();
    expect(s.status).toBe("failed");
    if (s.status !== "failed") return;
    expect(s.failure.kind).toBe("envelope");
    if (s.failure.kind !== "envelope") return;
    expect(s.failure.envelope.code).toBe("payload_too_large");
    expect(s.failure.envelope.message).toBe("Document exceeds the size limit (5 MB)");
    expect(s.failure.envelope.retryable).toBe(false);

    const errorTag = recorded.find(
      (r) => r.event === "web.doc.view" && (r.tags as Record<string, unknown>)?.event === "error-state-shown"
    );
    expect((errorTag!.tags as Record<string, unknown>).errorCode).toBe("payload_too_large");
  });

  it("500 server_error envelope is retryable and emits error-state-shown", async () => {
    const request = stubRequest(() => serverErrorResponse());
    const store = createDocReadStore({ request, telemetry });
    await store.open("ws-1", "doc.md");

    const s = store.getState();
    expect(s.status).toBe("failed");
    if (s.status !== "failed") return;
    expect(s.failure.kind).toBe("envelope");
    if (s.failure.kind !== "envelope") return;
    expect(s.failure.envelope.code).toBe("server_error");
    expect(s.failure.envelope.retryable).toBe(true);

    const errorTag = recorded.find(
      (r) => r.event === "web.doc.view" && (r.tags as Record<string, unknown>)?.event === "error-state-shown"
    );
    expect(errorTag).toBeDefined();
    expect((errorTag!.tags as Record<string, unknown>).errorCode).toBe("server_error");
  });

  it("transport throw classifies as unreachable", async () => {
    const request: DaemonRequest = vi.fn<DaemonRequest>(async () => {
      throw new TypeError("network failure");
    });
    const store = createDocReadStore({ request, telemetry });
    await store.open("ws-1", "doc.md");

    const s = store.getState();
    expect(s.status).toBe("failed");
    if (s.status !== "failed") return;
    expect(s.failure.kind).toBe("unreachable");
  });

  it("switching docs mid-flight stale-drops the superseded response (generation counter)", async () => {
    // First request: slow (returns a promise we control)
    let resolveFirst!: (r: Response) => void;
    const firstPromise = new Promise<Response>((resolve) => {
      resolveFirst = resolve;
    });

    let callCount = 0;
    const request: DaemonRequest = vi.fn<DaemonRequest>(async () => {
      callCount += 1;
      if (callCount === 1) return firstPromise;
      return docReadResponse({ content: "second", versionId: "v-2" });
    });

    const store = createDocReadStore({ request, telemetry });

    // Start first open but don't await yet
    const firstOpen = store.open("ws-1", "first.md");

    // Immediately open second (supersedes first)
    await store.open("ws-1", "second.md");

    // Resolve the first response (should be stale-dropped)
    resolveFirst(docReadResponse({ content: "first", versionId: "v-1" }));
    await firstOpen;

    // State should reflect second, not first
    const s = store.getState();
    expect(s.status).toBe("loaded");
    if (s.status !== "loaded") return;
    expect(s.content).toBe("second");
    expect(s.versionId).toBe("v-2");
  });

  it("retry re-opens the failed ws/path", async () => {
    let callCount = 0;
    const request: DaemonRequest = vi.fn<DaemonRequest>(async () => {
      callCount += 1;
      if (callCount === 1) return notFoundResponse();
      return docReadResponse({ content: "recovered", versionId: "v-ok" });
    });
    const store = createDocReadStore({ request, telemetry });

    await store.open("ws-1", "doc.md");
    expect(store.getState().status).toBe("failed");

    await store.retry();
    const s = store.getState();
    expect(s.status).toBe("loaded");
    if (s.status !== "loaded") return;
    expect(s.content).toBe("recovered");
  });

  it("degradedCount>0 emits degraded-marker-shown; orphanedCount>0 emits orphaned-marker-shown", async () => {
    const orphanedMarker = marker({ id: "o-1", orphaned: true });
    const request = stubRequest(() =>
      docReadResponse({ content: "text", markers: [orphanedMarker], degradedCount: 2 })
    );
    const store = createDocReadStore({ request, telemetry });
    await store.open("ws-1", "doc.md");

    const events = recorded.filter((r) => r.event === "web.doc.view").map((r) => (r.tags as Record<string, unknown>).event);
    expect(events).toContain("degraded-marker-shown");
    expect(events).toContain("orphaned-marker-shown");

    const degradedTag = recorded.find(
      (r) => r.event === "web.doc.view" && (r.tags as Record<string, unknown>).event === "degraded-marker-shown"
    );
    expect((degradedTag!.tags as Record<string, unknown>).degradedCount).toBe(2);

    const orphanedTag = recorded.find(
      (r) => r.event === "web.doc.view" && (r.tags as Record<string, unknown>).event === "orphaned-marker-shown"
    );
    expect((orphanedTag!.tags as Record<string, unknown>).orphanedCount).toBe(1);
  });

  it("carries the daemon's payloadInvalid stamp through parseAnnotation", async () => {
    // Response-only and easy to drop, exactly like `orphaned` above. Every
    // Accept gate reads `marker.payloadInvalid` (the comments-panel chip, the
    // action menu, the mobile review screen); if the parse swallows the stamp
    // the arm is reachable only from hand-built fixtures and the surfaces
    // offer an Accept the daemon will refuse with 400 bad_request.
    const invalid = marker({ id: "s-1", type: "suggestion", payloadInvalid: true });
    const request = stubRequest(() =>
      docReadResponse({ content: "text", markers: [invalid], versionId: "v-ok" })
    );
    const store = createDocReadStore({ request, telemetry });
    await store.open("ws-1", "doc.md");

    const s = store.getState();
    expect(s.status).toBe("loaded");
    if (s.status !== "loaded") return;
    expect(s.markers[0]?.payloadInvalid).toBe(true);
  });

  it("carries the daemon's contextChanged stamp through parseAnnotation (#741 D13)", async () => {
    const changed = marker({ id: "c-ctx", contextChanged: true });
    const request = stubRequest(() =>
      docReadResponse({ content: "text", markers: [changed], versionId: "v-ok" })
    );
    const store = createDocReadStore({ request, telemetry });
    await store.open("ws-1", "doc.md");

    const s = store.getState();
    expect(s.status).toBe("loaded");
    if (s.status !== "loaded") return;
    expect(s.markers[0]?.contextChanged).toBe(true);
  });

  it("telemetry tags never contain path/content/marker bodies", async () => {
    const m = marker({ id: "c-1", payload: { text: "secret marker text" } });
    const request = stubRequest(() =>
      docReadResponse({ content: "sensitive content text", markers: [m], versionId: "v-ok" })
    );
    const store = createDocReadStore({ request, telemetry });
    await store.open("ws-test", "plan.md");

    for (const rec of recorded) {
      const serialized = JSON.stringify(rec.tags ?? {});
      expect(serialized).not.toContain("plan.md");
      expect(serialized).not.toContain("sensitive content text");
      expect(serialized).not.toContain("secret marker text");
    }
  });

  it("URL encodes each path segment", async () => {
    const { request, calledWith } = capturingRequest(() =>
      docReadResponse({ content: "text" })
    );
    const store = createDocReadStore({ request, telemetry });
    await store.open("ws x", "dir/a b.md");

    expect(calledWith[0]).toBe("/v1/workspaces/ws%20x/docs/dir/a%20b.md");
  });

  describe("parseAnnotation mentions/assignedTo", () => {
    const base = {
      id: "c-1", type: "comment", author: "A", status: "open",
      replies: [], payload: { text: "x" }, spliceByteOffset: 0,
    };

    it("copies valid refs", () => {
      const a = parseDocReadBody({
        content: "",
        markers: [{
          ...base,
          mentions: [{ name: "Maya", principalId: "01H", principalKind: "user" }],
          assignedTo: { name: "review-bot", principalKind: "agent" },
        }],
        versionId: "v-1",
      })?.markers[0];
      expect(a?.mentions).toEqual([{ name: "Maya", principalId: "01H", principalKind: "user" }]);
      expect(a?.assignedTo).toEqual({ name: "review-bot", principalKind: "agent" });
    });

    it("drops invalid refs without rejecting the annotation", () => {
      const a = parseDocReadBody({
        content: "",
        markers: [{
          ...base,
          mentions: [{ name: "" }, "junk", { name: "Ok" }],
          assignedTo: { nope: true },
        }],
        versionId: "v-1",
      })?.markers[0];
      expect(a).not.toBeNull();
      expect(a?.mentions).toEqual([{ name: "Ok" }]);
      expect(a?.assignedTo).toBeUndefined();
    });
  });

  it("docReadPath encodes workspace and each path segment individually", () => {
    expect(docReadPath("ws x", "dir/a b.md")).toBe("/v1/workspaces/ws%20x/docs/dir/a%20b.md");
    expect(docReadPath("my-ws", "simple.md")).toBe("/v1/workspaces/my-ws/docs/simple.md");
    expect(docReadPath("ws/slash", "deep/nested/file.md")).toBe(
      "/v1/workspaces/ws%2Fslash/docs/deep/nested/file.md"
    );
  });

  // ---------------------------------------------------------------------------
  // silentRefresh: stays in "loaded" state (never "loading") — regression guard
  // for WEB-006 marker-op stale handling. The loaded subtree must never unmount
  // during a marker-op stale re-read so CommentComposer/AnnotationChip drafts survive.
  // ---------------------------------------------------------------------------

  describe("silentRefresh", () => {
    it("updates content/markers/versionId without transitioning through 'loading'", async () => {
      const m1 = marker({ id: "c-1", status: "open" });
      const m2 = marker({ id: "c-2", status: "resolved" });

      let callCount = 0;
      const request = vi.fn<DaemonRequest>(async () => {
        callCount++;
        if (callCount === 1) return docReadResponse({ content: "v0", markers: [m1], versionId: "V0" });
        return docReadResponse({ content: "v1", markers: [m2], versionId: "V1" });
      });

      const store = createDocReadStore({ request, telemetry });

      // First open to get to "loaded".
      await store.open("ws", "plan.md");
      const initialState = store.getState();
      expect(initialState.status).toBe("loaded");

      // Track all state transitions emitted during silentRefresh.
      const observedStatuses: string[] = [];
      const unsub = store.subscribe(() => {
        observedStatuses.push(store.getState().status);
      });

      await store.silentRefresh("ws", "plan.md");
      unsub();

      // CRITICAL: "loading" must NEVER appear in the observed transitions.
      // A "loading" emission would unmount the rendered subtree in DocumentView.
      expect(observedStatuses).not.toContain("loading");

      // The final state must be "loaded" with the refreshed content.
      const s = store.getState();
      expect(s.status).toBe("loaded");
      if (s.status === "loaded") {
        expect(s.content).toBe("v1");
        expect(s.versionId).toBe("V1");
        expect(s.markers).toHaveLength(1);
        expect(s.markers[0]?.id).toBe("c-2");
      }
    });

    it("falls back to open() (goes through loading) when not in loaded state", async () => {
      const request = vi.fn<DaemonRequest>(async () =>
        docReadResponse({ content: "hello", markers: [], versionId: "V0" })
      );
      const store = createDocReadStore({ request, telemetry });
      // Store is in "idle" — silentRefresh should fall back to open().
      expect(store.getState().status).toBe("idle");

      const observedStatuses: string[] = [];
      const unsub = store.subscribe(() => {
        observedStatuses.push(store.getState().status);
      });
      await store.silentRefresh("ws", "plan.md");
      unsub();

      // Falls back to open(): loading → loaded.
      expect(observedStatuses).toContain("loading");
      expect(store.getState().status).toBe("loaded");
    });

    it("transitions to failed on network error without going through loading", async () => {
      let callCount = 0;
      const request = vi.fn<DaemonRequest>(async () => {
        callCount++;
        if (callCount === 1) return docReadResponse({ content: "ok", markers: [], versionId: "V0" });
        throw new TypeError("network error");
      });
      const store = createDocReadStore({ request, telemetry });
      await store.open("ws", "plan.md");
      expect(store.getState().status).toBe("loaded");

      const observedStatuses: string[] = [];
      const unsub = store.subscribe(() => {
        observedStatuses.push(store.getState().status);
      });
      await store.silentRefresh("ws", "plan.md");
      unsub();

      expect(observedStatuses).not.toContain("loading");
      expect(store.getState().status).toBe("failed");
    });
  });

  // ---------------------------------------------------------------------------
  // trySilentRefresh: review iteration 3 (silent-failure-hunter HIGH finding)
  // — unlike silentRefresh, this method must NEVER fall back to open() when
  // not already "loaded". Falling back to open() would transition the shared
  // state through "loading"/"failed", which document-view.tsx's top-level
  // render switch intercepts before the "loaded" branch that hosts the
  // adopt-failure banner — tearing down the mounted editor for a failure the
  // caller (use-marker-op-adopt.ts) has its own localized recovery UI for.
  // ---------------------------------------------------------------------------

  describe("trySilentRefresh", () => {
    it("returns false and leaves state completely untouched when not already 'loaded' — no open() fallback, no 'loading'/'failed' transition, no network call", async () => {
      const request = vi.fn<DaemonRequest>(async () =>
        docReadResponse({ content: "hello", markers: [], versionId: "V0" })
      );
      const store = createDocReadStore({ request, telemetry });
      expect(store.getState().status).toBe("idle");

      const observedStatuses: string[] = [];
      const unsub = store.subscribe(() => {
        observedStatuses.push(store.getState().status);
      });

      const ok = await store.trySilentRefresh("ws", "plan.md");
      unsub();

      expect(ok).toBe(false);
      // Contract: the shared state is left COMPLETELY untouched — not even a
      // transient "loading" flash. No listener notification should fire at
      // all, since `state` is never reassigned.
      expect(observedStatuses).toEqual([]);
      expect(store.getState()).toEqual({ status: "idle" });
      expect(request).not.toHaveBeenCalled();
    });

    it("also leaves a 'failed' store untouched (not just 'idle') — no open() fallback regardless of the prior non-loaded status", async () => {
      let callCount = 0;
      const request = vi.fn<DaemonRequest>(async () => {
        callCount++;
        throw new TypeError("network error");
      });
      const store = createDocReadStore({ request, telemetry });
      await store.open("ws", "plan.md");
      expect(store.getState().status).toBe("failed");

      const ok = await store.trySilentRefresh("ws", "plan.md");

      expect(ok).toBe(false);
      expect(store.getState().status).toBe("failed"); // unchanged object identity's status — untouched, not re-fetched
      expect(callCount).toBe(1); // the failed open()'s single request — trySilentRefresh made no further calls
    });

    it("updates content/markers/versionId without transitioning through 'loading' when already loaded (mirrors silentRefresh's success path)", async () => {
      let callCount = 0;
      const request = vi.fn<DaemonRequest>(async () => {
        callCount++;
        if (callCount === 1) return docReadResponse({ content: "v0", markers: [], versionId: "V0" });
        return docReadResponse({ content: "v1", markers: [], versionId: "V1" });
      });
      const store = createDocReadStore({ request, telemetry });
      await store.open("ws", "plan.md");
      expect(store.getState().status).toBe("loaded");

      const observedStatuses: string[] = [];
      const unsub = store.subscribe(() => {
        observedStatuses.push(store.getState().status);
      });

      const ok = await store.trySilentRefresh("ws", "plan.md");
      unsub();

      expect(ok).toBe(true);
      expect(observedStatuses).not.toContain("loading");
      expect(observedStatuses).not.toContain("failed");
      const s = store.getState();
      expect(s.status).toBe("loaded");
      if (s.status === "loaded") {
        expect(s.content).toBe("v1");
        expect(s.versionId).toBe("V1");
      }
    });
  });
});

describe("contentHash plumbing (feat-2026-07-16-signoff)", () => {
  it("parseDocReadBody extracts contentHash", () => {
    const body = {
      content: "Hello\n",
      markers: [],
      degradedCount: 0,
      duplicateIdCount: 0,
      versionId: "v1",
      contentHash: "sha256:abc",
    };
    const parsed = parseDocReadBody(body);
    expect(parsed).not.toBeNull();
    expect(parsed!.contentHash).toBe("sha256:abc");
  });

  it("parseDocReadBody defaults contentHash to empty string when absent", () => {
    const body = { content: "Hello\n", markers: [], versionId: "v1" };
    const parsed = parseDocReadBody(body);
    expect(parsed).not.toBeNull();
    expect(parsed!.contentHash).toBe("");
  });
});

// ---------------------------------------------------------------------------
// Issue #428: a Reviewer seat's read carries the rung the approval ops run at
// (`x-dm-approval-capability`) beside its capped `x-dm-capability`. The host
// sends the second header only when the two differ, so its absence means "the
// same as capability".
// ---------------------------------------------------------------------------

describe("approvalCapability (issue #428 Reviewer seat)", () => {
  function readWith(headers: Record<string, string>): Response {
    const base = docReadResponse({ content: "Hello\n" });
    const merged = new Headers(base.headers);
    for (const [k, v] of Object.entries(headers)) merged.set(k, v);
    return new Response(base.body, { status: 200, headers: merged });
  }

  async function loadedWith(headers: Record<string, string>): Promise<DocReadState> {
    const store = createDocReadStore({ request: stubRequest(() => readWith(headers)) });
    await store.open("ws1", "plan.md");
    return store.getState();
  }

  it("reads the approval rung off its own header, beside the capped capability", async () => {
    const s = await loadedWith({ "x-dm-capability": "suggest", "x-dm-approval-capability": "edit" });
    expect(s.status).toBe("loaded");
    if (s.status !== "loaded") return;
    expect(s.capability).toBe("suggest");
    expect(s.approvalCapability).toBe("edit");
  });

  it("an absent approval header is the same as the capability", async () => {
    const s = await loadedWith({ "x-dm-capability": "comment" });
    if (s.status !== "loaded") throw new Error("not loaded");
    expect(s.approvalCapability).toBe("comment");
  });

  it("an unrestricted read (no headers) stays unrestricted on both", async () => {
    const s = await loadedWith({});
    if (s.status !== "loaded") throw new Error("not loaded");
    expect(s.capability).toBeNull();
    expect(s.approvalCapability).toBeNull();
  });

  it("an unrecognised approval header falls back to the capability rather than guessing", async () => {
    const s = await loadedWith({ "x-dm-capability": "suggest", "x-dm-approval-capability": "owner" });
    if (s.status !== "loaded") throw new Error("not loaded");
    expect(s.approvalCapability).toBe("suggest");
  });
});

describe("workspace image eligibility (#496)", () => {
  function readWith(value?: string): Response {
    const base = docReadResponse({ content: "Image document\n" });
    const headers = new Headers(base.headers);
    headers.set("x-dm-capability", "edit");
    if (value !== undefined) headers.set("x-dm-image-upload-allowed", value);
    return new Response(base.body, { status: 200, headers });
  }

  it("accepts only literal 1 and fails closed for missing or throwing header stubs", () => {
    expect(readImageUploadAllowedHeader(readWith("1"))).toBe(true);
    for (const value of [undefined, "true", "0", "01", "yes"]) {
      expect(readImageUploadAllowedHeader(readWith(value))).toBe(false);
    }
    expect(readImageUploadAllowedHeader({} as Response)).toBe(false);
    expect(readImageUploadAllowedHeader({ headers: { get() { throw new Error("stub"); } } } as unknown as Response)).toBe(false);
  });

  it("refreshes and rechecks eligibility without adopting new content during authorization checks", async () => {
    let value: string | undefined = "1";
    const store = createDocReadStore({ request: stubRequest(() => readWith(value)) });
    await store.open("ws1", "plan.md");
    const initial = store.getState();
    expect(initial.status === "loaded" && initial.imageUploadAllowed).toBe(true);
    value = undefined;
    await store.silentRefresh("ws1", "plan.md");
    const refreshed = store.getState();
    expect(refreshed.status === "loaded" && refreshed.imageUploadAllowed).toBe(false);
    value = "1";
    expect(await store.recheckAuthorization?.("ws1", "plan.md")).toBe("allowed");
    const rechecked = store.getState();
    expect(rechecked.status === "loaded" && rechecked.imageUploadAllowed).toBe(true);
    value = "true";
    expect(await store.trySilentRefresh("ws1", "plan.md")).toBe(true);
    const malformed = store.getState();
    expect(malformed.status === "loaded" && malformed.imageUploadAllowed).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Issue #1185: where the reader's access came from (`x-dm-access-source` +
// `x-dm-access-group`). Display only; absent for owners and the local daemon.
// ---------------------------------------------------------------------------

describe("accessSource (issue #1185)", () => {
  function readWith(headers: Record<string, string>): Response {
    const base = docReadResponse({ content: "Hello\n" });
    const merged = new Headers(base.headers);
    for (const [k, v] of Object.entries(headers)) merged.set(k, v);
    return new Response(base.body, { status: 200, headers: merged });
  }

  async function loadedWith(headers: Record<string, string>): Promise<DocReadState> {
    const store = createDocReadStore({ request: stubRequest(() => readWith(headers)) });
    await store.open("ws1", "plan.md");
    return store.getState();
  }

  it("parses a group grant's source and decodes its name on open", async () => {
    const s = await loadedWith({
      "x-dm-capability": "comment",
      "x-dm-access-source": "workspace-group",
      "x-dm-access-group": "W-7%20team",
    });
    if (s.status !== "loaded") throw new Error("not loaded");
    expect(s.accessSource).toEqual({ kind: "workspace", group: { name: "W-7 team" } });
  });

  it("parses direct, member and auditor sources", async () => {
    const direct = await loadedWith({ "x-dm-access-source": "document" });
    if (direct.status !== "loaded") throw new Error("not loaded");
    expect(direct.accessSource).toEqual({ kind: "document", group: null });
    const member = await loadedWith({ "x-dm-access-source": "member" });
    if (member.status !== "loaded") throw new Error("not loaded");
    expect(member.accessSource).toEqual({ kind: "member" });
    const auditor = await loadedWith({ "x-dm-access-source": "auditor" });
    if (auditor.status !== "loaded") throw new Error("not loaded");
    expect(auditor.accessSource).toEqual({ kind: "auditor" });
  });

  it("absent headers (owner, local daemon, older host) read as null", async () => {
    const s = await loadedWith({});
    if (s.status !== "loaded") throw new Error("not loaded");
    expect(s.accessSource).toBeNull();
  });

  it("an unknown source token reads as null rather than a guess", async () => {
    const s = await loadedWith({ "x-dm-access-source": "owner", "x-dm-access-group": "W-7" });
    if (s.status !== "loaded") throw new Error("not loaded");
    expect(s.accessSource).toBeNull();
  });

  it("a bad percent-encoding keeps the group but drops its name", async () => {
    const s = await loadedWith({ "x-dm-access-source": "document-group", "x-dm-access-group": "W-7%E0%A4%A" });
    if (s.status !== "loaded") throw new Error("not loaded");
    expect(s.accessSource).toEqual({ kind: "document", group: { name: null } });
  });

  it("a stubbed Response with no or throwing headers reads as null", () => {
    expect(readAccessSourceHeader({} as Response)).toBeNull();
    expect(
      readAccessSourceHeader({ headers: { get() { throw new Error("stub"); } } } as unknown as Response)
    ).toBeNull();
  });

  it("silentRefresh re-reads the source (a grant can change mid-session)", async () => {
    let headers: Record<string, string> = { "x-dm-access-source": "workspace-group", "x-dm-access-group": "W-7%20team" };
    const store = createDocReadStore({ request: stubRequest(() => readWith(headers)) });
    await store.open("ws1", "plan.md");
    const first = store.getState();
    if (first.status !== "loaded") throw new Error("not loaded");
    expect(first.accessSource).toEqual({ kind: "workspace", group: { name: "W-7 team" } });

    headers = { "x-dm-access-source": "document" };
    await store.silentRefresh("ws1", "plan.md");
    const refreshed = store.getState();
    if (refreshed.status !== "loaded") throw new Error("not loaded");
    expect(refreshed.accessSource).toEqual({ kind: "document", group: null });

    headers = {};
    expect(await store.trySilentRefresh("ws1", "plan.md")).toBe(true);
    const cleared = store.getState();
    if (cleared.status !== "loaded") throw new Error("not loaded");
    expect(cleared.accessSource).toBeNull();
  });
});
