// @vitest-environment jsdom
//
// Unit tests for the useCommentsView hook — the fallback DECISION logic behind
// AC scenario 5 ("In-place auto-falls back to list when it can't render").
//
// Both fallback triggers (Code view AND narrow pane) reach the hook as a single
// `canInPlace` boolean. jsdom cannot fire the ResizeObserver that measures pane
// width, so the width path itself is left to manual/e2e; but the decision the
// width drives — degrade effectiveMode to "list" WITHOUT overwriting the stored
// preference, emit a single "fallback" telemetry event, and restore "inplace"
// when the constraint clears — is fully exercised here by toggling canInPlace.

import { renderHook, act } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useCommentsView } from "../src/workspaces/use-comments-view";
import type { Telemetry, WebTelemetryEvent, TelemetryTags, TagsFor } from "../src/connection/telemetry";

function stubLocalStorage(initial: Record<string, string> = {}): Map<string, string> {
  const store = new Map<string, string>(Object.entries(initial));
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => { store.set(k, v); },
    removeItem: (k: string) => { store.delete(k); },
    clear: () => { store.clear(); },
    get length() { return store.size; },
    key: (i: number) => [...store.keys()][i] ?? null,
  });
  return store;
}

type Recorded = { event: WebTelemetryEvent; tags: TelemetryTags | undefined };

function recordingTelemetry(): { telemetry: Telemetry; events: Recorded[] } {
  const events: Recorded[] = [];
  return {
    events,
    telemetry: {
      emit<E extends WebTelemetryEvent>(event: E, tags?: TagsFor<E>): void {
        events.push({ event, tags: tags as TelemetryTags | undefined });
      },
    },
  };
}

const WS = "01WSHOOK0000000000000000";

beforeEach(() => { stubLocalStorage(); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("useCommentsView: defaults", () => {
  it("defaults preference and effectiveMode to 'list' when nothing is stored", () => {
    const { result } = renderHook(() =>
      useCommentsView({ ws: WS, canInPlace: true, commentCount: 0 })
    );
    expect(result.current.preference).toBe("list");
    expect(result.current.effectiveMode).toBe("list");
  });

  it("does NOT emit a fallback event on initial mount in list mode", () => {
    const { telemetry, events } = recordingTelemetry();
    renderHook(() =>
      useCommentsView({ ws: WS, canInPlace: false, commentCount: 3, telemetry })
    );
    expect(events).toHaveLength(0);
  });
});

describe("useCommentsView: manual selection", () => {
  it("setMode('inplace') updates preference, persists it, and emits a 'manual' event", () => {
    const store = stubLocalStorage();
    const { telemetry, events } = recordingTelemetry();
    const { result } = renderHook(() =>
      useCommentsView({ ws: WS, canInPlace: true, commentCount: 2, telemetry })
    );

    act(() => { result.current.setMode("inplace"); });

    expect(result.current.preference).toBe("inplace");
    expect(result.current.effectiveMode).toBe("inplace");
    expect(store.get("draftmesh.commentsView")).toBe("inplace");
    expect(events).toHaveLength(1);
    expect(events[0]!.event).toBe("web.comments.viewmode");
    expect(events[0]!.tags).toMatchObject({ ws: WS, mode: "inplace", trigger: "manual" });
  });
});

describe("useCommentsView: auto-fallback when canInPlace goes false (Code view / narrow pane)", () => {
  it("degrades effectiveMode to 'list' but keeps preference 'inplace', and emits ONE 'fallback' event", () => {
    stubLocalStorage({ "draftmesh.commentsView": "inplace" });
    const { telemetry, events } = recordingTelemetry();

    const { result, rerender } = renderHook(
      ({ canInPlace }) => useCommentsView({ ws: WS, canInPlace, commentCount: 1, telemetry }),
      { initialProps: { canInPlace: true } }
    );

    // Starts in-place (preference inplace + canInPlace true), no fallback yet.
    expect(result.current.effectiveMode).toBe("inplace");
    expect(events.filter((e) => e.tags && (e.tags as { trigger?: string }).trigger === "fallback")).toHaveLength(0);

    // Constraint kicks in (entered Code view OR pane narrowed).
    act(() => { rerender({ canInPlace: false }); });

    expect(result.current.effectiveMode).toBe("list");
    // Stored preference is NOT overwritten by the fallback.
    expect(result.current.preference).toBe("inplace");

    const fallbacks = events.filter((e) => (e.tags as { trigger?: string }).trigger === "fallback");
    expect(fallbacks).toHaveLength(1);
    expect(fallbacks[0]!.tags).toMatchObject({ ws: WS, mode: "list", trigger: "fallback" });
  });

  it("restores 'inplace' when the constraint clears, without a second fallback or manual event", () => {
    stubLocalStorage({ "draftmesh.commentsView": "inplace" });
    const { telemetry, events } = recordingTelemetry();

    const { result, rerender } = renderHook(
      ({ canInPlace }) => useCommentsView({ ws: WS, canInPlace, commentCount: 1, telemetry }),
      { initialProps: { canInPlace: true } }
    );

    act(() => { rerender({ canInPlace: false }); }); // fallback to list
    act(() => { rerender({ canInPlace: true }); });  // widen / leave Code view

    expect(result.current.effectiveMode).toBe("inplace");
    expect(result.current.preference).toBe("inplace");
    // Exactly one fallback event total; no manual events were triggered.
    expect(events.filter((e) => (e.tags as { trigger?: string }).trigger === "fallback")).toHaveLength(1);
    expect(events.filter((e) => (e.tags as { trigger?: string }).trigger === "manual")).toHaveLength(0);
  });
});
