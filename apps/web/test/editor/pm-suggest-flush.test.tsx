// @vitest-environment jsdom
//
// Phase 2b: integration coverage for pm-suggest-flush.ts's
// `createSuggestFlushController` — snapshot-all-before-first-POST, sequential
// POSTs through the REAL marker-op pipeline (marker-op-store.ts +
// anchor-hints.ts's submitSuggestion, mocked fetch only), and the
// pm-editor.tsx re-projection loss guard. Mirrors pm-suggest-capture-view
// .test.tsx's jsdom setup/PmEditor-via-ref conventions, plus marker-op-store
// .test.ts's mocked-fetch conventions.
//
// "Adoption" (what use-marker-op-adopt.ts does in production after a
// successful marker write — re-fetch canonical content, replace the buffer)
// is driven EXPLICITLY by individual tests via `handle.adopt(...)` (#1461
// U5.5: PmEditor's `source` prop is read at mount only, so re-rendering with
// new bytes re-projects nothing), at whatever moment each scenario needs it —
// never automatically wired into `submit`'s success path (see
// `buildController`'s own doc comment for why: a suggestion's own marks are
// still live in the doc right after a successful add, so an automatic
// adopt-on-every-success would immediately re-trigger pm-editor.tsx's
// pre-adopt full flush on that same region). Every adopt here is followed by
// an assertion that it actually re-projected, so a silently inert adopt path
// cannot leave these tests passing vacuously.
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRef, forwardRef } from "react";
import type { Node as PMNode } from "@tiptap/pm/model";

import { EditorState } from "@tiptap/pm/state";

import { PmEditor, type PmEditorHandle } from "../../src/editor/pm/pm-editor";
import { buildPmSchema } from "../../src/editor/pm/pm-schema";
import { buildTypeOverTr, suggestCapturePlugins } from "../../src/editor/pm/pm-suggest-capture";
import { scanPendingRegions } from "../../src/editor/pm/pm-suggest-regions";
import { TABLE_AMBIGUOUS_ROW_REASON } from "../../src/editor/pm/pm-table-cell-text";
import { parseMarkdownToPm } from "../../src/editor/pm/md-to-pm";
import {
  createSuggestFlushController,
  payloadFromDescriptor,
  type SuggestFlushController,
  type SuggestFlushSubmit,
} from "../../src/editor/pm/pm-suggest-flush";
import type { PendingRegion, SuggestFlushCause } from "../../src/editor/pm/pm-suggest-regions";
import type { SuggestPayloadDescriptor } from "../../src/editor/pm/pm-suggest-payload";
import { createMarkerOpStore, type MarkerOpStore } from "../../src/workspaces/marker-op-store";
import { submitSuggestion } from "../../src/editor/anchor-hints";
import type { DaemonRequest } from "../../src/connection/connection-store";
import type { Telemetry, TelemetryTags, WebTelemetryEvent } from "../../src/connection/telemetry";
import { blockContentRange, posAtOffset } from "./suggest-capture-driver";
import { marker, markerAddResponse, staleResponse } from "../helpers";

// jsdom has no layout engine — same minimal polyfills as
// pm-suggest-capture-view.test.tsx / pm-suggestion-decor.test.tsx.
if (!document.elementFromPoint) {
  document.elementFromPoint = () => null;
}
if (!Range.prototype.getClientRects) {
  Range.prototype.getClientRects = () => ({
    length: 0,
    item: () => null,
    [Symbol.iterator]: function* () {},
  }) as unknown as DOMRectList;
}
if (!Range.prototype.getBoundingClientRect) {
  Range.prototype.getBoundingClientRect = () =>
    ({ x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 }) as DOMRect;
}

afterEach(cleanup);

const WS = "ws-1";
const DOC_PATH = "doc.md";

// ---------------------------------------------------------------------------
// Harness: PmEditor in Suggest. The "adoption" step is `pmRef.current!.adopt`
// — the same door use-marker-op-adopt.ts drives in production.
// ---------------------------------------------------------------------------

interface HarnessProps {
  initialSource: string;
  telemetry?: Telemetry;
  onSuggestFlush?: (regions: PendingRegion[], cause: SuggestFlushCause, doc: PMNode) => void;
  suggestGuard?: { hasUnsnapshotPending(doc: PMNode): boolean };
  suggestIdleFlushMs?: number;
}

const Harness = forwardRef<PmEditorHandle, HarnessProps>(
  function Harness({ initialSource, telemetry, onSuggestFlush, suggestGuard, suggestIdleFlushMs }, ref) {
    return (
      <PmEditor
        ref={ref}
        source={initialSource}
        mode="suggest"
        telemetry={telemetry}
        onSuggestFlush={onSuggestFlush}
        suggestGuard={suggestGuard}
        suggestIdleFlushMs={suggestIdleFlushMs}
      />
    );
  }
);

/** Recording Telemetry stub: captures every emitted (event, tags) pair in order. */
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

interface RequestCall {
  init?: { body?: string; keepalive?: boolean };
  body: Record<string, unknown> | undefined;
}

/** A mocked `DaemonRequest` recording every call; `handler` decides the response (or throws to simulate a transport failure). */
function makeStubRequest(
  handler: (call: RequestCall, callIndex: number) => Response | Promise<Response>
): { request: DaemonRequest; calls: RequestCall[] } {
  const calls: RequestCall[] = [];
  const request: DaemonRequest = vi.fn(async (_path: string, init?: { body?: string; keepalive?: boolean }) => {
    const call: RequestCall = {
      init,
      body: init?.body !== undefined ? (JSON.parse(init.body) as Record<string, unknown>) : undefined,
    };
    calls.push(call);
    return handler(call, calls.length - 1);
  }) as unknown as DaemonRequest;
  return { request, calls };
}

interface ControllerHarness {
  controller: SuggestFlushController;
  store: MarkerOpStore;
  calls: RequestCall[];
  postingLog: boolean[];
  /** Current "canonical" source as the test/harness understands it (mirrors what's rendered). */
  sourceRef: { current: string };
}

/**
 * Wires a real `MarkerOpStore` (mocked fetch) + `submitSuggestion` +
 * `createSuggestFlushController` together. Deliberately does NOT auto-adopt
 * on a successful submit: a suggestion's `addMarker` response never rewrites
 * the surrounding prose (the daemon only inserts a marker envelope near the
 * anchor — the edit itself lands on Accept, a later story), so the JUST-
 * submitted region's marks are still live in the doc when the response comes
 * back. Since pm-editor.tsx's `handle.adopt` fires its pre-adopt full flush
 * on EVERY re-projection — regardless of why the bytes changed — wiring
 * "adopt" automatically into every successful submit would immediately
 * re-flush that same still-pending region, cascading. Tests below that need
 * an "adoption" moment call `pmRef.current!.adopt(...)` explicitly, once, at
 * the exact point the scenario calls for it.
 *
 * `liveProjection: true` backs `getParse` with the editor's own
 * `committedSource()`, as document-view.tsx's controller does in production,
 * instead of the hand-driven `sourceRef`.
 */
function buildController(opts: {
  pmRef: React.RefObject<PmEditorHandle | null>;
  initialSource: string;
  request: DaemonRequest;
  telemetry?: Telemetry;
  liveProjection?: boolean;
}): ControllerHarness & { getSchema(): NonNullable<PmEditorHandle["editor"]>["schema"] } {
  const store = createMarkerOpStore({ request: opts.request });
  const sourceRef = { current: opts.initialSource };
  const baseVersionIdRef = { current: "V0" };
  const postingLog: boolean[] = [];
  // Cache the schema rather than re-reading `pmRef.current` on every call:
  // `@tiptap/react`'s `useEditor` defers the real `Editor.destroy()` by a
  // macrotask past unmount (see the STORY-012 memory note on this), so a
  // trailing `destroy`-cause flush can fire after the test's `cleanup()`
  // already nulled the ref — this cache keeps that harmless.
  let cachedSchema: NonNullable<PmEditorHandle["editor"]>["schema"] | null = null;
  const getSchema = (): NonNullable<PmEditorHandle["editor"]>["schema"] => {
    const editor = opts.pmRef.current?.editor;
    if (editor) cachedSchema = editor.schema;
    if (cachedSchema === null) throw new Error("test harness: no schema captured yet");
    return cachedSchema;
  };

  // `liveProjection`: the last `committedSource()` read, cached for the same
  // reason as the schema (a destroy-cause flush after `cleanup()`).
  const getSource = (): string => {
    if (opts.liveProjection === true) {
      const live = opts.pmRef.current;
      if (live) sourceRef.current = live.committedSource();
    }
    return sourceRef.current;
  };

  const controller = createSuggestFlushController({
    getParse: () => parseMarkdownToPm(getSource(), getSchema()),
    telemetry: opts.telemetry,
    onPostingChange: (posting) => postingLog.push(posting),
    submit: async (d) => {
      await submitSuggestion(
        store,
        WS,
        DOC_PATH,
        { quote: d.anchor, spliceByteOffset: d.spliceByteOffset },
        payloadFromDescriptor(d),
        "",
        baseVersionIdRef.current,
        [],
        "typeover"
      );
      const state = store.getState();
      if (state.status !== "succeeded") {
        throw new Error(`submit did not succeed: status=${state.status}`);
      }
      baseVersionIdRef.current = state.versionId;
      return "adopted";
    },
  });

  return { controller, store, calls: [], postingLog, sourceRef, getSchema };
}

function typeOverAt(editor: PmEditorHandle["editor"], from: number, to: number, text: string): void {
  const tr = buildTypeOverTr(editor!.state, from, to, text);
  if (tr === null) throw new Error("buildTypeOverTr returned null");
  editor!.view.dispatch(tr);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("createSuggestFlushController", () => {
  it("(1) snapshots ALL pending regions before the first POST, POSTs in document order, and the second region's payload survives a doc-wiping re-projection while it's still queued", async () => {
    const initialSource = "First paragraph.\n\nSecond paragraph.\n";
    let resolveFirst!: (r: Response) => void;
    const firstPending = new Promise<Response>((res) => {
      resolveFirst = res;
    });
    let callIndex = 0;
    const { request, calls } = makeStubRequest(() => {
      callIndex += 1;
      if (callIndex === 1) return firstPending;
      return markerAddResponse(marker({ id: `c-${callIndex}` }), `V${callIndex}`);
    });

    const pmRef = createRef<PmEditorHandle>();
    const harness = buildController({ pmRef, initialSource, request });

    // Hold: cursor-leave fires when the second edit's own selection lands
    // away from the first region — swallowed here so BOTH regions are still
    // pending when the single `flushPendingSuggestions()` call below fires.
    const holdRef = { current: true };
    const onSuggestFlush = (regions: PendingRegion[], cause: SuggestFlushCause, doc: PMNode): void => {
      if (holdRef.current) return;
      harness.controller.handleFlush(regions, cause, doc);
    };

    await act(async () => {
      render(
        <Harness
          ref={pmRef}
          initialSource={initialSource}
          onSuggestFlush={onSuggestFlush}
          suggestGuard={harness.controller}
        />
      );
    });
    const editor = pmRef.current!.editor!;

    act(() => {
      const range0 = blockContentRange(editor.state.doc, 0);
      const from0 = posAtOffset(editor.state.doc, range0.from, range0.to, 0);
      const to0 = posAtOffset(editor.state.doc, range0.from, range0.to, 5); // "First"
      typeOverAt(editor, from0, to0, "FIRST");
    });
    act(() => {
      const range1 = blockContentRange(editor.state.doc, 1);
      const from1 = posAtOffset(editor.state.doc, range1.from, range1.to, 0);
      const to1 = posAtOffset(editor.state.doc, range1.from, range1.to, 6); // "Second"
      typeOverAt(editor, from1, to1, "SECOND");
    });

    holdRef.current = false;
    act(() => {
      pmRef.current!.flushPendingSuggestions();
    });

    // Both regions were snapshotted and queued by the single synchronous call
    // above; the first POST is in flight (held), the second hasn't started.
    await waitFor(() => expect(calls.length).toBe(1));
    expect(calls[0]!.body?.["payload"]).toMatchObject({ replacement: "FIRST" });

    // Simulate an UNRELATED concurrent re-projection (e.g. a collaborator's
    // edit landing elsewhere) while the first region's submit is still in
    // flight and the second region's descriptor is still queued, un-sent.
    // pm-editor.tsx's pre-adopt full flush re-scans the still-live doc here
    // (nothing has wiped it yet) — both regions re-snapshot to byte-identical
    // descriptors (same source, same unmoved doc) and dedupe against the
    // still-queued entries, so nothing new is enqueued and the guard sees
    // everything as already snapshotted. The wipe that follows then removes
    // both regions' marks from the LIVE doc — but the ALREADY-QUEUED
    // descriptor objects are plain data, untouched by that.
    act(() => {
      pmRef.current!.adopt("First paragraph.\n\nSecond paragraph.\n\nInserted note.\n");
    });
    // The adopt really re-projected: the new bytes are the projection and the
    // pending marks are gone from the live doc.
    expect(pmRef.current!.getParse().source).toBe("First paragraph.\n\nSecond paragraph.\n\nInserted note.\n");
    expect(scanPendingRegions(editor.state.doc)).toHaveLength(0);

    await act(async () => {
      resolveFirst(markerAddResponse(marker({ id: "c-1" }), "V1"));
      await waitFor(() => expect(calls.length).toBe(2));
    });

    // The second POST's body is the SECOND region's descriptor, unaffected
    // by the intervening wipe.
    expect(calls[1]!.body?.["payload"]).toMatchObject({ replacement: "SECOND" });

    await waitFor(() => expect(harness.controller.posting).toBe(false));
  });

  it("(2) onPostingChange reports true during the drain and false once it settles", async () => {
    const initialSource = "Hello world\n";
    const { request } = makeStubRequest(() => markerAddResponse(marker(), "V1"));
    const pmRef = createRef<PmEditorHandle>();
    const harness = buildController({ pmRef, initialSource, request });

    await act(async () => {
      render(
        <Harness
          ref={pmRef}
          initialSource={initialSource}
          onSuggestFlush={(r, c, d) => harness.controller.handleFlush(r, c, d)}
        />
      );
    });
    const editor = pmRef.current!.editor!;

    act(() => {
      const range = blockContentRange(editor.state.doc, 0);
      const from = posAtOffset(editor.state.doc, range.from, range.to, 0);
      const to = posAtOffset(editor.state.doc, range.from, range.to, 5); // "Hello"
      typeOverAt(editor, from, to, "Howdy");
    });

    act(() => {
      pmRef.current!.flushPendingSuggestions();
    });

    expect(harness.postingLog[0]).toBe(true);
    await waitFor(() => expect(harness.postingLog[harness.postingLog.length - 1]).toBe(false));
    expect(harness.postingLog).toEqual([true, false]);
  });

  it("(3) a failed submit keeps the region's marks and retains it for a retry; a later, extended edit re-snapshots fresh (not the stale descriptor)", async () => {
    const initialSource = "Hello world\n";
    let callIndex = 0;
    const { request, calls } = makeStubRequest(() => {
      callIndex += 1;
      if (callIndex === 1) throw new Error("network down");
      return markerAddResponse(marker(), "V1");
    });

    const pmRef = createRef<PmEditorHandle>();
    const harness = buildController({ pmRef, initialSource, request });

    await act(async () => {
      render(
        <Harness
          ref={pmRef}
          initialSource={initialSource}
          onSuggestFlush={(r, c, d) => harness.controller.handleFlush(r, c, d)}
        />
      );
    });
    const editor = pmRef.current!.editor!;

    act(() => {
      const range = blockContentRange(editor.state.doc, 0);
      const from = posAtOffset(editor.state.doc, range.from, range.to, 5); // right after "Hello"
      typeOverAt(editor, from, from, ",");
    });
    act(() => {
      pmRef.current!.flushPendingSuggestions();
    });

    await waitFor(() => expect(calls.length).toBe(1));
    await waitFor(() => expect(harness.controller.posting).toBe(false));

    // The region's marks are still live — nothing was adopted, nothing lost.
    let sawIns = false;
    editor.state.doc.descendants((node) => {
      if (node.isText && node.marks.some((m) => m.type.name === "suggestIns")) sawIns = true;
    });
    expect(sawIns).toBe(true);

    // Extend the pending insertion, then retry.
    act(() => {
      const range = blockContentRange(editor.state.doc, 0);
      const commaOffset = editor.state.doc.textBetween(range.from, range.to).indexOf(",") + 1;
      const pos = posAtOffset(editor.state.doc, range.from, range.to, commaOffset);
      typeOverAt(editor, pos, pos, " dear");
    });
    act(() => {
      pmRef.current!.flushPendingSuggestions();
    });

    await waitFor(() => expect(calls.length).toBe(2));
    // Fresh snapshot reflects the EXTENDED text, not the original stale ",".
    expect(calls[1]!.body?.["payload"]).toMatchObject({ replacement: ", dear" });
  });

  it("(4) a 412 stale response leaves marks intact and does not throw", async () => {
    const initialSource = "Hello world\n";
    const { request, calls } = makeStubRequest(() => staleResponse());

    const pmRef = createRef<PmEditorHandle>();
    const harness = buildController({ pmRef, initialSource, request });

    await act(async () => {
      render(
        <Harness
          ref={pmRef}
          initialSource={initialSource}
          onSuggestFlush={(r, c, d) => harness.controller.handleFlush(r, c, d)}
        />
      );
    });
    const editor = pmRef.current!.editor!;

    act(() => {
      const range = blockContentRange(editor.state.doc, 0);
      const from = posAtOffset(editor.state.doc, range.from, range.to, 0);
      const to = posAtOffset(editor.state.doc, range.from, range.to, 5);
      typeOverAt(editor, from, to, "Howdy");
    });
    act(() => {
      pmRef.current!.flushPendingSuggestions();
    });

    await waitFor(() => expect(calls.length).toBe(1));
    await waitFor(() => expect(harness.controller.posting).toBe(false));
    expect(harness.store.getState().status).toBe("stale");

    let sawPending = false;
    editor.state.doc.descendants((node) => {
      if (node.isText && node.marks.some((m) => m.type.name === "suggestIns" || m.type.name === "suggestDel")) {
        sawPending = true;
      }
    });
    expect(sawPending).toBe(true);
  });

  it("(5) two full-flush causes before the first fetch resolves POST exactly once per region", async () => {
    const initialSource = "Hello world\n";
    let resolveFirst!: (r: Response) => void;
    const pending = new Promise<Response>((res) => {
      resolveFirst = res;
    });
    const { request, calls } = makeStubRequest(() => pending);

    const pmRef = createRef<PmEditorHandle>();
    const harness = buildController({ pmRef, initialSource, request });

    await act(async () => {
      render(
        <Harness
          ref={pmRef}
          initialSource={initialSource}
          onSuggestFlush={(r, c, d) => harness.controller.handleFlush(r, c, d)}
        />
      );
    });
    const editor = pmRef.current!.editor!;

    act(() => {
      const range = blockContentRange(editor.state.doc, 0);
      const from = posAtOffset(editor.state.doc, range.from, range.to, 0);
      const to = posAtOffset(editor.state.doc, range.from, range.to, 5);
      typeOverAt(editor, from, to, "Howdy");
    });

    // Two full-flush causes in a row, before the (held) fetch resolves.
    act(() => {
      pmRef.current!.flushPendingSuggestions();
      pmRef.current!.flushPendingSuggestions();
    });

    expect(calls.length).toBe(1);

    await act(async () => {
      resolveFirst(markerAddResponse(marker(), "V1"));
      await waitFor(() => expect(harness.controller.posting).toBe(false));
    });
    expect(calls.length).toBe(1);
  });

  it("(7) a redundant flush AFTER a successful submit does not re-POST the same still-marked region (duplicate-marker regression); an identical edit against a freshly adopted projection DOES submit", async () => {
    const initialSource = "Hello world\n";
    let callIndex = 0;
    const { request, calls } = makeStubRequest(() => {
      callIndex += 1;
      return markerAddResponse(marker({ id: `c-${callIndex}` }), `V${callIndex}`);
    });

    const pmRef = createRef<PmEditorHandle>();
    const harness = buildController({ pmRef, initialSource, request, liveProjection: true });

    await act(async () => {
      render(
        <Harness
          ref={pmRef}
          initialSource={initialSource}
          onSuggestFlush={(r, c, d) => harness.controller.handleFlush(r, c, d)}
          suggestGuard={harness.controller}
        />
      );
    });
    const editor = pmRef.current!.editor!;

    act(() => {
      const range = blockContentRange(editor.state.doc, 0);
      const from = posAtOffset(editor.state.doc, range.from, range.to, 0);
      const to = posAtOffset(editor.state.doc, range.from, range.to, 5); // "Hello"
      typeOverAt(editor, from, to, "Howdy");
    });
    act(() => {
      pmRef.current!.flushPendingSuggestions();
    });

    await waitFor(() => expect(calls.length).toBe(1));
    await waitFor(() => expect(harness.controller.posting).toBe(false));

    // The submit succeeded, but nothing rewrote the prose — the region's
    // suggestIns/suggestDel marks are STILL live in the doc, and the source
    // hasn't changed yet. A redundant flush trigger firing in exactly this
    // gap (blur+cursor-leave both firing, the unmount-time flush, or the
    // pre-adopt full flush arriving one instant before the wipe) is the bug:
    // without the `submitted` memory this would re-snapshot the identical
    // content and enqueue (then POST) a byte-identical second descriptor.
    act(() => {
      pmRef.current!.flushPendingSuggestions();
    });
    expect(calls.length).toBe(1);

    // Adoption: the canonical source changes (a paragraph is appended
    // elsewhere — "Hello world" itself is untouched at the same offsets, so
    // a repeat of the exact same gesture below produces a BYTE-IDENTICAL
    // descriptor to the one already submitted above). pm-editor.tsx's
    // pre-adopt full flush fires its own handleFlush call here too, one
    // more instant before the wipe, still against the OLD source — also
    // deduped, and the re-projection loss guard (`suggestGuard` above)
    // confirms nothing was dropped.
    //
    // Ordering is load-bearing, and it is pm-editor.tsx's: `handle.adopt`
    // runs `requestFullFlush(view, "pre-adopt")` SYNCHRONOUSLY, BEFORE it
    // dispatches the replaceWith that actually wipes the doc. At that
    // instant `getParse()` MUST still resolve to the OLD source: the region
    // being (re-)snapshotted is anchored against the STILL-LIVE (unwiped)
    // doc, and `snapshotRegionPayload` extracts anchors from `parse.blocks`/
    // `parse.source` (pm-suggest-payload.ts) — feeding it the NEW source
    // here would anchor against the wrong block bytes, and `pruneSubmitted`
    // would evict the just-submitted entry and POST a duplicate. This
    // harness's `getParse` reads the editor's own `committedSource()`
    // (`liveProjection`, as document-view.tsx does), so the adopt itself
    // must advance it only AFTER the flush — and must advance it, or the
    // identical edit below would be deduped against the gone projection.
    act(() => {
      pmRef.current!.adopt("Hello world\n\nSecond paragraph.\n");
    });
    expect(pmRef.current!.getParse().source).toBe("Hello world\n\nSecond paragraph.\n");
    expect(pmRef.current!.committedSource()).toBe("Hello world\n\nSecond paragraph.\n");
    expect(scanPendingRegions(editor.state.doc)).toHaveLength(0);
    expect(calls.length).toBe(1);

    // A brand-new edit, IDENTICAL in wire content to the first one, against
    // the freshly adopted (now plain, unmarked) projection: the `submitted`
    // memory must NOT suppress this — its recorded source no longer matches
    // `getParse().source`, so the projection it guarded against is gone.
    act(() => {
      const range = blockContentRange(editor.state.doc, 0);
      const from = posAtOffset(editor.state.doc, range.from, range.to, 0);
      const to = posAtOffset(editor.state.doc, range.from, range.to, 5); // "Hello"
      typeOverAt(editor, from, to, "Howdy");
    });
    act(() => {
      pmRef.current!.flushPendingSuggestions();
    });

    await waitFor(() => expect(calls.length).toBe(2));
    expect(calls[1]!.body?.["payload"]).toMatchObject({ replacement: "Howdy" });
  });

  it("(8) a mid-drain submit rejection retains the rest of the queue (never drops it) and telemeters the drop; resumeDrain recovers it", async () => {
    const initialSource = "First paragraph.\n\nSecond paragraph.\n";
    const { telemetry, events } = recordingTelemetry();
    const pmRef = createRef<PmEditorHandle>();

    let submitCallCount = 0;
    const submit: SuggestFlushSubmit = async () => {
      submitCallCount += 1;
      if (submitCallCount === 1) throw new Error("simulated POST failure");
      return "adopted";
    };

    let cachedSchema: NonNullable<PmEditorHandle["editor"]>["schema"] | null = null;
    const getSchema = (): NonNullable<PmEditorHandle["editor"]>["schema"] => {
      const editor = pmRef.current?.editor;
      if (editor) cachedSchema = editor.schema;
      if (cachedSchema === null) throw new Error("test harness: no schema captured yet");
      return cachedSchema;
    };

    const controller = createSuggestFlushController({
      getParse: () => parseMarkdownToPm(initialSource, getSchema()),
      telemetry,
      submit,
    });

    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    // Hold both regions pending (same convention as test (1)) so a single
    // flushPendingSuggestions() call snapshots BOTH before the first POST.
    const holdRef = { current: true };
    const onSuggestFlush = (regions: PendingRegion[], cause: SuggestFlushCause, doc: PMNode): void => {
      if (holdRef.current) return;
      controller.handleFlush(regions, cause, doc);
    };

    await act(async () => {
      render(
        <Harness
          ref={pmRef}
          initialSource={initialSource}
          onSuggestFlush={onSuggestFlush}
          suggestGuard={controller}
        />
      );
    });
    const editor = pmRef.current!.editor!;

    act(() => {
      const range0 = blockContentRange(editor.state.doc, 0);
      const from0 = posAtOffset(editor.state.doc, range0.from, range0.to, 0);
      const to0 = posAtOffset(editor.state.doc, range0.from, range0.to, 5); // "First"
      typeOverAt(editor, from0, to0, "FIRST");
    });
    act(() => {
      const range1 = blockContentRange(editor.state.doc, 1);
      const from1 = posAtOffset(editor.state.doc, range1.from, range1.to, 0);
      const to1 = posAtOffset(editor.state.doc, range1.from, range1.to, 6); // "Second"
      typeOverAt(editor, from1, to1, "SECOND");
    });

    holdRef.current = false;
    act(() => {
      pmRef.current!.flushPendingSuggestions();
    });

    await waitFor(() => expect(submitCallCount).toBe(1));
    await waitFor(() => expect(controller.posting).toBe(false));

    // The tail (the second region's descriptor) is RETAINED, never dropped.
    expect(controller.queuedCount).toBe(1);
    expect(events).toContainEqual(
      expect.objectContaining({ event: "web.suggest.flush_drain_failed", tags: { retainedCount: 1 } })
    );

    controller.resumeDrain();
    await waitFor(() => expect(submitCallCount).toBe(2));
    await waitFor(() => expect(controller.posting).toBe(false));
    expect(controller.queuedCount).toBe(0);

    errorSpy.mockRestore();
  });

  it("(9) an adopt-timeout outcome dedupes the timed-out descriptor (never re-POSTs it) and retains the rest; resumeDrain posts the rest, and a later redundant flush re-fires no duplicate POST", async () => {
    const initialSource = "First paragraph.\n\nSecond paragraph.\n";
    const { telemetry, events } = recordingTelemetry();
    const pmRef = createRef<PmEditorHandle>();

    let submitCallCount = 0;
    const submit: SuggestFlushSubmit = async () => {
      submitCallCount += 1;
      if (submitCallCount === 1) return "adopt-timeout";
      return "adopted";
    };

    let cachedSchema: NonNullable<PmEditorHandle["editor"]>["schema"] | null = null;
    const getSchema = (): NonNullable<PmEditorHandle["editor"]>["schema"] => {
      const editor = pmRef.current?.editor;
      if (editor) cachedSchema = editor.schema;
      if (cachedSchema === null) throw new Error("test harness: no schema captured yet");
      return cachedSchema;
    };

    const controller = createSuggestFlushController({
      getParse: () => parseMarkdownToPm(initialSource, getSchema()),
      telemetry,
      submit,
    });

    const holdRef = { current: true };
    const onSuggestFlush = (regions: PendingRegion[], cause: SuggestFlushCause, doc: PMNode): void => {
      if (holdRef.current) return;
      controller.handleFlush(regions, cause, doc);
    };

    await act(async () => {
      render(
        <Harness
          ref={pmRef}
          initialSource={initialSource}
          onSuggestFlush={onSuggestFlush}
          suggestGuard={controller}
        />
      );
    });
    const editor = pmRef.current!.editor!;

    act(() => {
      const range0 = blockContentRange(editor.state.doc, 0);
      const from0 = posAtOffset(editor.state.doc, range0.from, range0.to, 0);
      const to0 = posAtOffset(editor.state.doc, range0.from, range0.to, 5); // "First"
      typeOverAt(editor, from0, to0, "FIRST");
    });
    act(() => {
      const range1 = blockContentRange(editor.state.doc, 1);
      const from1 = posAtOffset(editor.state.doc, range1.from, range1.to, 0);
      const to1 = posAtOffset(editor.state.doc, range1.from, range1.to, 6); // "Second"
      typeOverAt(editor, from1, to1, "SECOND");
    });

    holdRef.current = false;
    act(() => {
      pmRef.current!.flushPendingSuggestions();
    });

    await waitFor(() => expect(submitCallCount).toBe(1));
    await waitFor(() => expect(controller.posting).toBe(false));

    // The timed-out descriptor is already in the `submitted` dedupe memory —
    // only the SECOND descriptor remains queued.
    expect(controller.queuedCount).toBe(1);
    expect(events).toContainEqual(expect.objectContaining({ event: "web.suggest.flush_adopt_timeout" }));

    controller.resumeDrain();
    await waitFor(() => expect(submitCallCount).toBe(2));
    await waitFor(() => expect(controller.posting).toBe(false));
    expect(controller.queuedCount).toBe(0);

    // A later redundant flush trigger (both regions' marks are still live in
    // this test's doc — nothing here ever simulates a real adoption
    // re-projection) must not re-POST either descriptor: both are now in the
    // `submitted` dedupe memory.
    act(() => {
      pmRef.current!.flushPendingSuggestions();
    });
    expect(submitCallCount).toBe(2);
  });

  describe("(6) re-projection loss guard", () => {
    it("(a) without a wired suggestGuard/onSuggestFlush, a re-projection over unsnapshotted pending marks fires telemetry and throws in DEV", async () => {
      const initialSource = "Hello world\n";
      const { telemetry, events } = recordingTelemetry();
      const pmRef = createRef<PmEditorHandle>();

      await act(async () => {
        render(
          <Harness
            ref={pmRef}
            initialSource={initialSource}
            telemetry={telemetry}
            // No suggestGuard, and onSuggestFlush does NOT snapshot anything —
            // exposes the "nothing captured the pending region" case.
            onSuggestFlush={() => {}}
          />
        );
      });
      const editor = pmRef.current!.editor!;

      act(() => {
        const range = blockContentRange(editor.state.doc, 0);
        const from = posAtOffset(editor.state.doc, range.from, range.to, 0);
        const to = posAtOffset(editor.state.doc, range.from, range.to, 5);
        typeOverAt(editor, from, to, "Howdy");
      });

      expect(() => {
        act(() => {
          pmRef.current!.adopt("Replaced entirely.\n");
        });
      }).toThrow(/unsnapshotted pending marks/);

      expect(events).toContainEqual({ event: "web.suggest.pending_dropped", tags: { site: "reprojection" } });
    });

    it("(b) with a properly wired flush controller, the same adopt does NOT drop pending marks or fire the guard", async () => {
      const initialSource = "Hello world\n";
      const { telemetry, events } = recordingTelemetry();
      const { request } = makeStubRequest(() => markerAddResponse(marker(), "V1"));

      const pmRef = createRef<PmEditorHandle>();
      const harness = buildController({ pmRef, initialSource, request, telemetry });

      await act(async () => {
        render(
          <Harness
            ref={pmRef}
            initialSource={initialSource}
            telemetry={telemetry}
            onSuggestFlush={(r, c, d) => harness.controller.handleFlush(r, c, d)}
            suggestGuard={harness.controller}
          />
        );
      });
      const editor = pmRef.current!.editor!;

      act(() => {
        const range = blockContentRange(editor.state.doc, 0);
        const from = posAtOffset(editor.state.doc, range.from, range.to, 0);
        const to = posAtOffset(editor.state.doc, range.from, range.to, 5);
        typeOverAt(editor, from, to, "Howdy");
      });

      expect(() => {
        act(() => {
          pmRef.current!.adopt("Replaced entirely.\n");
        });
      }).not.toThrow();
      // The adopt really re-projected (a no-op adopt would pass the checks
      // above vacuously).
      expect(pmRef.current!.getParse().source).toBe("Replaced entirely.\n");
      expect(editor.state.doc.textContent).toBe("Replaced entirely.");

      expect(events).not.toContainEqual(
        expect.objectContaining({ event: "web.suggest.pending_dropped" })
      );
    });
  });
});

describe("#1172 Unit 5: a refused table-cell type-over", () => {
  // Headless: the controller alone, against a parse of a document whose
  // table has two identical rows, so no table-safe quote can anchor a
  // type-over in either.
  const TWO_ROWS = "Intro.\n\n| ID | Done |\n| --- | --- |\n| R1 | Yes |\n| R1 | Yes |\n";

  function cellPos(doc: PMNode, row: number, column: number): number {
    let found = -1;
    doc.descendants((node, pos) => {
      if (found !== -1) return false;
      if (node.type.name !== "table") return true;
      let at = pos + 1;
      for (let r = 0; r < row; r++) at += node.child(r).nodeSize;
      at += 1;
      for (let c = 0; c < column; c++) at += node.child(row).child(c).nodeSize;
      found = at + 1;
      return false;
    });
    if (found === -1) throw new Error("no table");
    return found;
  }

  it("reports the reason through onRefused, POSTs nothing, leaves the marks, and does not count as submittable pending work; a later flush that refuses nothing clears it", () => {
    const schema = buildPmSchema();
    const parse = parseMarkdownToPm(TWO_ROWS, schema);
    let state = EditorState.create({ schema, doc: parse.doc, plugins: suggestCapturePlugins() });
    const submit = vi.fn<SuggestFlushSubmit>(async () => "adopted");
    const onRefused = vi.fn<(reason: string | null) => void>();
    const controller = createSuggestFlushController({ getParse: () => parse, submit, onRefused });

    // Type over the second row's "Yes".
    const yes = cellPos(state.doc, 2, 1);
    const tr = buildTypeOverTr(state, yes, yes + "Yes".length, "No");
    if (tr === null) throw new Error("buildTypeOverTr returned null");
    state = state.apply(tr);
    const regions = scanPendingRegions(state.doc);
    expect(regions).toHaveLength(1);

    controller.handleFlush(regions, "imperative", state.doc);
    expect(submit).not.toHaveBeenCalled();
    expect(onRefused).toHaveBeenCalledWith(TABLE_AMBIGUOUS_ROW_REASON);
    expect(scanPendingRegions(state.doc)).toHaveLength(1);
    expect(controller.hasSubmittablePending(state.doc)).toBe(false);
    // The re-projection guard still counts it as snapshotted (the pass saw it).
    expect(controller.hasUnsnapshotPending(state.doc)).toBe(false);

    // A type-over in the prose is submittable; the flush refuses nothing now,
    // so the strip's refusal is cleared.
    const intro = 1;
    const tr2 = buildTypeOverTr(state, intro, intro + "Intro".length, "Start");
    if (tr2 === null) throw new Error("buildTypeOverTr returned null");
    state = state.apply(tr2);
    const regions2 = scanPendingRegions(state.doc);
    expect(regions2).toHaveLength(2);
    expect(controller.hasSubmittablePending(state.doc)).toBe(true);
    controller.handleFlush(regions2, "imperative", state.doc);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit.mock.calls[0]![0].anchor).toBe("Intro");
    // The table region is still refused on this pass, so the reason stays;
    // the prose region, POSTed but not yet adopted, is still pending work
    // (its marks leave only on adoption), so a leave still waits for it.
    expect(onRefused).toHaveBeenLastCalledWith(TABLE_AMBIGUOUS_ROW_REASON);
    expect(controller.hasSubmittablePending(state.doc)).toBe(true);
  });

  it("onRefused(null) after a pass with regions and no refusal", () => {
    const schema = buildPmSchema();
    const src = "Intro.\n";
    const parse = parseMarkdownToPm(src, schema);
    let state = EditorState.create({ schema, doc: parse.doc, plugins: suggestCapturePlugins() });
    const submit = vi.fn<SuggestFlushSubmit>(async () => "adopted");
    const onRefused = vi.fn<(reason: string | null) => void>();
    const controller = createSuggestFlushController({ getParse: () => parse, submit, onRefused });
    const tr = buildTypeOverTr(state, 1, 1 + "Intro".length, "Start");
    state = state.apply(tr!);
    controller.handleFlush(scanPendingRegions(state.doc), "imperative", state.doc);
    expect(onRefused).toHaveBeenCalledWith(null);
    // No regions at all: nothing to report either way.
    onRefused.mockClear();
    controller.handleFlush([], "imperative", state.doc);
    expect(onRefused).not.toHaveBeenCalled();
  });
});

describe("payloadFromDescriptor", () => {
  const base = { anchor: "x", spliceByteOffset: 1, blockFallback: false } as const;

  it.each([
    [{ ...base, op: "replace" as const, replacement: "y" }, { op: "replace", replacement: "y" }],
    [{ ...base, op: "delete" as const }, { op: "delete" }],
    [{ ...base, op: "insert" as const, replacement: "z" }, { op: "insert", replacement: "z" }],
  ])("maps %o -> %o", (descriptor, expected) => {
    expect(payloadFromDescriptor(descriptor as SuggestPayloadDescriptor)).toEqual(expected);
  });
});

// ---------------------------------------------------------------------------
// Issue #451: the idle trigger feeding the real controller. A type-over saves
// after a typing pause with the caret still inside it, as ONE keepalive POST,
// and the triggers that fire on the same still-marked region afterwards
// (imperative/hide, cursor-leave, blur) are absorbed by the controller's
// dedupe instead of POSTing a duplicate suggestion.
// ---------------------------------------------------------------------------

describe("idle autosave through the controller (#451)", () => {
  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
  });

  it("POSTs once after the idle window, keepalive, and later triggers on the same region never POST again", async () => {
    const initialSource = "Hello world\n";
    const { request, calls } = makeStubRequest(() => markerAddResponse(marker({ id: "s-idle-1", type: "suggestion", payload: { op: "replace", replacement: "Howdy" } }), "V1"));
    const pmRef = createRef<PmEditorHandle>();
    const harness = buildController({ pmRef, initialSource, request });

    await act(async () => {
      render(
        <Harness
          ref={pmRef}
          initialSource={initialSource}
          suggestIdleFlushMs={1500}
          onSuggestFlush={(r, c, d) => harness.controller.handleFlush(r, c, d)}
        />
      );
    });
    const editor = pmRef.current!.editor!;
    vi.useFakeTimers();

    act(() => {
      const range = blockContentRange(editor.state.doc, 0);
      const from = posAtOffset(editor.state.doc, range.from, range.to, 0);
      const to = posAtOffset(editor.state.doc, range.from, range.to, 5); // "Hello"
      typeOverAt(editor, from, to, "Howdy");
    });
    expect(calls).toHaveLength(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1499);
    });
    expect(calls).toHaveLength(0);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.init?.keepalive).toBe(true);
    expect(calls[0]!.body).toMatchObject({
      type: "suggestion",
      anchor: { quote: "Hello" },
      payload: { op: "replace", replacement: "Howdy" },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(harness.controller.posting).toBe(false);

    // The region's marks are still live (no adoption in this harness): every
    // other trigger re-offers it, and none of them may POST it again.
    act(() => {
      pmRef.current!.flushPendingSuggestions();
    });
    act(() => {
      editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    });
    act(() => {
      editor.view.dom.dispatchEvent(new FocusEvent("blur"));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(calls).toHaveLength(1);
  });
});
