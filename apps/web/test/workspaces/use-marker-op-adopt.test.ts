// @vitest-environment jsdom
//
// Review iteration 2 (pr-test-analyzer Critical #2 / Important #5, folded
// into one work item per the action plan): a dedicated, deterministic unit
// test for the adopt state machine's versionId race-guard and its
// failure/timeout paths — the exact regression the hook's own inline comment
// describes as previously caught only by a probabilistic real-browser e2e
// (jsdom component tests "accidentally" avoided it because their mocked
// fetches happened to resolve across enough flushed microtask ticks).
//
// Drives `useMarkerOpAdopt` directly via `renderHook`, backed by a fake
// `DocReadStore` whose "loaded" state and `trySilentRefresh()` outcome can be
// driven manually — no full `<App/>`/daemon-fetch timing involved.

import { renderHook, act } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { adoptCanonicalContent } from "../../src/editor/annotation-controller";
import {
  useMarkerOpAdopt,
  type MarkerAdoptOutcome,
  type MarkerOpAdoptResult,
} from "../../src/workspaces/use-marker-op-adopt";
import type { DocReadState, DocReadStore } from "../../src/workspaces/doc-read-store";
import type { MarkerOpState } from "../../src/workspaces/marker-op-store";

const WS = "ws-1";
const PATH = "plan.md";
const BASE_CONTENT = "# Plan\n\nhello world";

/** A fake DocReadStore whose "loaded" state and `trySilentRefresh()` outcome
 *  are both driven manually by the test — no fetch/timer machinery. */
function makeFakeDocReadStore(initial: DocReadState): {
  store: DocReadStore;
  setState: (next: DocReadState) => void;
  trySilentRefresh: ReturnType<typeof vi.fn>;
} {
  let state = initial;
  const listeners = new Set<() => void>();
  function setState(next: DocReadState): void {
    state = next;
    for (const l of listeners) l();
  }
  const trySilentRefresh = vi.fn(async (_ws: string, _path: string) => true);
  const store: DocReadStore = {
    getState: () => state,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    open: vi.fn(async () => {}),
    silentRefresh: vi.fn(async () => {}),
    trySilentRefresh,
    retry: vi.fn(async () => Promise.resolve()),
  };
  return { store, setState, trySilentRefresh };
}

/**
 * Review iteration 3 (code-reviewer Critical / silent-failure-hunter Finding
 * 2): a fake `DocReadStore` whose `trySilentRefresh()` mirrors the REAL
 * store's coupling — a successful refresh calls `setState()` to the fetched
 * snapshot BEFORE its promise resolves `true` (see
 * `doc-read-store.ts`'s `fetchLoadedSnapshot`/`trySilentRefresh`). The
 * `makeFakeDocReadStore` helper above decouples "refresh resolves" from "the
 * store's version actually advances" (its `trySilentRefresh` never calls
 * `setState` at all), which is exactly why the retry-livelock in this
 * iteration's Critical finding wasn't caught by the existing suite. This
 * helper closes that gap: `trySilentRefresh` returns a promise that only
 * settles when the test explicitly calls `resolveTrySilentRefresh`, which —
 * like the real implementation — updates `state` first and resolves `true`
 * after, or resolves `false` while leaving `state` completely untouched.
 */
function makeCoupledFakeDocReadStore(initial: DocReadState): {
  store: DocReadStore;
  setState: (next: DocReadState) => void;
  /** Settle the oldest still-pending `trySilentRefresh()` call. Pass a
   *  `DocReadState` to simulate a successful fetch (state is updated, THEN
   *  the call resolves `true` — mirroring the real store's ordering); pass
   *  `null` to simulate a genuine fetch failure (state is left untouched,
   *  the call resolves `false`). */
  resolveTrySilentRefresh: (next: DocReadState | null) => void;
} {
  let state = initial;
  const listeners = new Set<() => void>();
  function setState(next: DocReadState): void {
    state = next;
    for (const l of listeners) l();
  }
  const pendingResolvers: Array<(ok: boolean) => void> = [];
  const trySilentRefresh = vi.fn((_ws: string, _path: string) => {
    return new Promise<boolean>((resolve) => {
      pendingResolvers.push(resolve);
    });
  });
  function resolveTrySilentRefresh(next: DocReadState | null): void {
    const resolve = pendingResolvers.shift();
    if (resolve === undefined) throw new Error("no pending trySilentRefresh() call to resolve");
    if (next === null) {
      resolve(false);
      return;
    }
    setState(next);
    resolve(true);
  }
  const store: DocReadStore = {
    getState: () => state,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    open: vi.fn(async () => {}),
    silentRefresh: vi.fn(async () => {}),
    trySilentRefresh,
    retry: vi.fn(async () => Promise.resolve()),
  };
  return { store, setState, resolveTrySilentRefresh };
}

function makeView(doc: string): EditorView {
  return new EditorView({ state: EditorState.create({ doc }), parent: document.body });
}

/** #1461 U5.2: the hook takes an `adopt(content): MarkerAdoptOutcome`
 *  callback. This is the CodeMirror adopter editor-shell.tsx passes — no live
 *  view means the bytes did not land (`"failed"`). */
function cmAdopter(getView: () => EditorView | null): (content: string) => MarkerAdoptOutcome {
  return (content) => {
    const view = getView();
    if (view === null) return "failed";
    adoptCanonicalContent(view, content);
    return "adopted";
  };
}

const idleOp: MarkerOpState = { status: "idle" };

function succeededAdd(versionId: string): MarkerOpState {
  return {
    status: "succeeded",
    ws: WS,
    path: PATH,
    op: { kind: "add", anchor: { quote: "hello", spliceByteOffset: 9 }, text: "hi" },
    versionId,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("useMarkerOpAdopt — versionId race-guard (review iteration 2)", () => {
  it("adopts a newer, non-exact-match versionId snapshot that already reflects the op's write (was: hung in 'pending' forever)", () => {
    const { store, setState, trySilentRefresh } = makeFakeDocReadStore({
      status: "loaded",
      ws: WS,
      path: PATH,
      content: BASE_CONTENT,
      markers: [],
      degradedCount: 0,
      orphanedCount: 0,
      versionId: "V0",
      contentHash: "",
    });
    const view = makeView(BASE_CONTENT);

    const { result, rerender } = renderHook<MarkerOpAdoptResult, { markerOpState: MarkerOpState }>(
      ({ markerOpState }) =>
        useMarkerOpAdopt({ docReadStore: store, markerOpState, adopt: cmAdopter(() => view) }),
      { initialProps: { markerOpState: idleOp } }
    );

    expect(result.current.adoptState.status).toBe("idle");

    // The op succeeds, returning V1 — but a DIFFERENT client's write lands
    // first and the refresh observes V2 instead (this codebase's append-only
    // git-tip model guarantees V2 already contains V1's own write).
    act(() => rerender({ markerOpState: succeededAdd("V1") }));

    expect(result.current.adoptState).toMatchObject({ status: "pending", ws: WS, path: PATH, versionId: "V1", baseVersionId: "V0" });
    expect(result.current.editingLocked).toBe(true);
    expect(trySilentRefresh).toHaveBeenCalledWith(WS, PATH);

    const contentAtV2 = `${BASE_CONTENT}\n\n<!-- @draftmesh{"id":"c-1"} -->`;
    act(() => {
      setState({
        status: "loaded",
        ws: WS,
        path: PATH,
        content: contentAtV2,
        markers: [],
        degradedCount: 0,
        orphanedCount: 0,
        versionId: "V2", // NOT equal to adoptState.versionId ("V1") — the old exact-match gate would hang here forever.
        contentHash: "",
      });
    });

    expect(result.current.adoptState.status).toBe("idle");
    expect(result.current.editingLocked).toBe(false);
    expect(result.current.justAdoptedOpKind).toBe("add");
    expect(view.state.doc.toString()).toBe(contentAtV2);
  });

  it("does NOT adopt the pre-refresh stale snapshot still sitting in the store on the very same render pending is set (the ordering race the exact-match gate also had to guard against)", () => {
    const { store, setState } = makeFakeDocReadStore({
      status: "loaded",
      ws: WS,
      path: PATH,
      content: BASE_CONTENT,
      markers: [],
      degradedCount: 0,
      orphanedCount: 0,
      versionId: "V0",
      contentHash: "",
    });
    const view = makeView(BASE_CONTENT);

    const { result, rerender } = renderHook<MarkerOpAdoptResult, { markerOpState: MarkerOpState }>(
      ({ markerOpState }) =>
        useMarkerOpAdopt({ docReadStore: store, markerOpState, adopt: cmAdopter(() => view) }),
      { initialProps: { markerOpState: idleOp } }
    );

    act(() => rerender({ markerOpState: succeededAdd("V1") }));
    // docReadState is STILL the stale V0 snapshot (the refresh hasn't landed
    // yet) — must remain pending, not adopt the stale bytes.
    expect(result.current.adoptState.status).toBe("pending");
    expect(view.state.doc.toString()).toBe(BASE_CONTENT);

    // Re-setting the SAME stale snapshot again (e.g. an unrelated listener
    // notification) must still not adopt it.
    act(() => {
      setState({
        status: "loaded",
        ws: WS,
        path: PATH,
        content: BASE_CONTENT,
        markers: [],
        degradedCount: 0,
        orphanedCount: 0,
        versionId: "V0",
        contentHash: "",
      });
    });
    expect(result.current.adoptState.status).toBe("pending");
    expect(view.state.doc.toString()).toBe(BASE_CONTENT);
  });
});

describe("useMarkerOpAdopt — failure/timeout paths never leave 'pending' stuck forever (review iteration 2)", () => {
  it("resolves to 'failed' once the bounded pending timeout elapses, if the versionId never advances past base", () => {
    vi.useFakeTimers();
    const { store } = makeFakeDocReadStore({
      status: "loaded",
      ws: WS,
      path: PATH,
      content: BASE_CONTENT,
      markers: [],
      degradedCount: 0,
      orphanedCount: 0,
      versionId: "V0",
      contentHash: "",
    });
    const view = makeView(BASE_CONTENT);

    const { result, rerender } = renderHook<MarkerOpAdoptResult, { markerOpState: MarkerOpState }>(
      ({ markerOpState }) =>
        useMarkerOpAdopt({ docReadStore: store, markerOpState, adopt: cmAdopter(() => view), pendingTimeoutMs: 50 }),
      { initialProps: { markerOpState: idleOp } }
    );

    act(() => rerender({ markerOpState: succeededAdd("V1") }));
    expect(result.current.adoptState.status).toBe("pending");

    // The versionId never advances past the pre-op base (a synthetic worst
    // case — under this codebase's append-only-tip model this shouldn't
    // happen, but the hook must never hang silently regardless).
    act(() => vi.advanceTimersByTime(49));
    expect(result.current.adoptState.status).toBe("pending");

    act(() => vi.advanceTimersByTime(2));
    expect(result.current.adoptState.status).toBe("failed");
    expect(result.current.editingLocked).toBe(true); // still locked — retry() is the only way out
  });

  it("resolves to 'failed' immediately when trySilentRefresh() itself reports failure (its own dedicated failure channel, independent of the timeout)", async () => {
    const { store, setState, trySilentRefresh } = makeFakeDocReadStore({
      status: "loaded",
      ws: WS,
      path: PATH,
      content: BASE_CONTENT,
      markers: [],
      degradedCount: 0,
      orphanedCount: 0,
      versionId: "V0",
      contentHash: "",
    });
    trySilentRefresh.mockResolvedValue(false);
    const view = makeView(BASE_CONTENT);

    const { result, rerender } = renderHook<MarkerOpAdoptResult, { markerOpState: MarkerOpState }>(
      ({ markerOpState }) =>
        useMarkerOpAdopt({ docReadStore: store, markerOpState, adopt: cmAdopter(() => view) }),
      { initialProps: { markerOpState: idleOp } }
    );

    await act(async () => {
      rerender({ markerOpState: succeededAdd("V1") });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(result.current.adoptState.status).toBe("failed");
    expect(result.current.editingLocked).toBe(true);

    // Retry re-issues the refresh; this time it succeeds via a version
    // advance, and unlocks in one step.
    trySilentRefresh.mockResolvedValue(true);
    act(() => result.current.retry());
    expect(result.current.adoptState.status).toBe("pending");

    act(() => {
      setState({
        status: "loaded",
        ws: WS,
        path: PATH,
        content: `${BASE_CONTENT} v2`,
        markers: [],
        degradedCount: 0,
        orphanedCount: 0,
        versionId: "V1",
        contentHash: "",
      });
    });

    expect(result.current.adoptState.status).toBe("idle");
    expect(result.current.editingLocked).toBe(false);
    expect(view.state.doc.toString()).toBe(`${BASE_CONTENT} v2`);
  });

  it("never reports success without applying bytes: an adopter with no live surface (false) at the adopt tick fails instead of silently reporting idle", () => {
    const { store, setState } = makeFakeDocReadStore({
      status: "loaded",
      ws: WS,
      path: PATH,
      content: BASE_CONTENT,
      markers: [],
      degradedCount: 0,
      orphanedCount: 0,
      versionId: "V0",
      contentHash: "",
    });

    const { result, rerender } = renderHook<MarkerOpAdoptResult, { markerOpState: MarkerOpState }>(
      ({ markerOpState }) =>
        useMarkerOpAdopt({ docReadStore: store, markerOpState, adopt: cmAdopter(() => null) }),
      { initialProps: { markerOpState: idleOp } }
    );

    act(() => rerender({ markerOpState: succeededAdd("V1") }));
    act(() => {
      setState({
        status: "loaded",
        ws: WS,
        path: PATH,
        content: `${BASE_CONTENT} v2`,
        markers: [],
        degradedCount: 0,
        orphanedCount: 0,
        versionId: "V1",
        contentHash: "",
      });
    });

    // The gate condition was satisfied (versionId advanced past base), but
    // there is no live view to apply the bytes to — must NOT report "idle"
    // (= adopted). Before this fix, this branch silently set `idle` with the
    // canonical bytes never actually landing in any buffer.
    expect(result.current.adoptState.status).toBe("failed");
    expect(result.current.editingLocked).toBe(true);
  });
});

describe("useMarkerOpAdopt — retry-livelock fix (review iteration 3, against a store that mirrors real setState-before-resolve coupling)", () => {
  it("(a) an adopt()-false failure followed by Retry adopts in one step once a live view returns — no second network round-trip needed", () => {
    const { store, resolveTrySilentRefresh } = makeCoupledFakeDocReadStore({
      status: "loaded",
      ws: WS,
      path: PATH,
      content: BASE_CONTENT,
      markers: [],
      degradedCount: 0,
      orphanedCount: 0,
      versionId: "V0",
      contentHash: "",
    });
    let view: EditorView | null = null; // simulates a torn-down EditorSurface at adopt time

    const { result, rerender } = renderHook<MarkerOpAdoptResult, { markerOpState: MarkerOpState }>(
      ({ markerOpState }) =>
        useMarkerOpAdopt({ docReadStore: store, markerOpState, adopt: cmAdopter(() => view) }),
      { initialProps: { markerOpState: idleOp } }
    );

    act(() => rerender({ markerOpState: succeededAdd("V1") }));
    expect(result.current.adoptState).toMatchObject({ status: "pending", baseVersionId: "V0" });

    // The refresh succeeds and lands the op's own version into the shared
    // store — but there is no live view to dispatch into.
    act(() => {
      resolveTrySilentRefresh({
        status: "loaded",
        ws: WS,
        path: PATH,
        content: `${BASE_CONTENT} v1`,
        markers: [],
        degradedCount: 0,
        orphanedCount: 0,
        versionId: "V1",
        contentHash: "",
      });
    });

    expect(result.current.adoptState.status).toBe("failed");
    // Critical: baseVersionId must be carried forward UNCHANGED (still "V0",
    // the original pre-op base) — NOT recaptured as "V1" (the store's
    // now-current version), which is exactly what produced the livelock.
    expect(result.current.adoptState).toMatchObject({ baseVersionId: "V0" });

    // The view comes back (e.g. EditorSurface remounted).
    const liveView = makeView(`${BASE_CONTENT} v1`);
    view = liveView;

    act(() => result.current.retry());

    // One step: the store already sits past the held pre-op base ("V1" !==
    // "V0"), so this adopts immediately — no need to wait for retry's own
    // (still in-flight, unresolved) trySilentRefresh call.
    expect(result.current.adoptState.status).toBe("idle");
    expect(result.current.editingLocked).toBe(false);
    expect(result.current.justAdoptedOpKind).toBe("add");
    expect(liveView.state.doc.toString()).toBe(`${BASE_CONTENT} v1`);
  });

  it("(b) adopts immediately, with no pending purgatory, when the store already sits at the op's own returned versionId at adopt start", () => {
    const { store } = makeCoupledFakeDocReadStore({
      status: "loaded",
      ws: WS,
      path: PATH,
      content: `${BASE_CONTENT} v1`,
      markers: [],
      degradedCount: 0,
      orphanedCount: 0,
      versionId: "V1",
      contentHash: "",
    });
    const view = makeView(`${BASE_CONTENT} v1`);

    const { result, rerender } = renderHook<MarkerOpAdoptResult, { markerOpState: MarkerOpState }>(
      ({ markerOpState }) =>
        useMarkerOpAdopt({ docReadStore: store, markerOpState, adopt: cmAdopter(() => view) }),
      { initialProps: { markerOpState: idleOp } }
    );

    // The op returns "V1" — the read-store is already loaded at exactly that
    // version at the moment this hook captures baseVersionId, so the
    // "differs from base" half of the gate can never fire on its own; only
    // the op's-own-versionId exact-match clause can save this from hanging
    // forever.
    act(() => rerender({ markerOpState: succeededAdd("V1") }));

    expect(result.current.adoptState.status).toBe("idle");
    expect(result.current.editingLocked).toBe(false);
    expect(result.current.justAdoptedOpKind).toBe("add");
    expect(view.state.doc.toString()).toBe(`${BASE_CONTENT} v1`);
  });

  it("(c) adopts immediately when an unrelated concurrent refresh (not this hook's own trySilentRefresh call) already landed the op's own version before this hook's base capture ran", () => {
    const { store, resolveTrySilentRefresh } = makeCoupledFakeDocReadStore({
      status: "loaded",
      ws: WS,
      path: PATH,
      content: BASE_CONTENT,
      markers: [],
      degradedCount: 0,
      orphanedCount: 0,
      versionId: "V0",
      contentHash: "",
    });
    const view = makeView(BASE_CONTENT);

    // Simulate a concurrent background refresh racing ahead of this hook
    // (e.g. connection-screens.tsx's `workspace.file.changed` handler, or
    // another client/tab) that lands exactly the op's own versionId via the
    // real store's setState-before-resolve coupling, BEFORE the op is even
    // observed as "succeeded" by this hook (so effect 1's base capture sees
    // it already sitting at "V1").
    void store.trySilentRefresh(WS, PATH);
    resolveTrySilentRefresh({
      status: "loaded",
      ws: WS,
      path: PATH,
      content: `${BASE_CONTENT} v1`,
      markers: [],
      degradedCount: 0,
      orphanedCount: 0,
      versionId: "V1",
      contentHash: "",
    });

    const { result, rerender } = renderHook<MarkerOpAdoptResult, { markerOpState: MarkerOpState }>(
      ({ markerOpState }) =>
        useMarkerOpAdopt({ docReadStore: store, markerOpState, adopt: cmAdopter(() => view) }),
      { initialProps: { markerOpState: idleOp } }
    );

    // The op returns "V1" — exactly the version the concurrent refresh
    // already landed before this hook's own base capture ran.
    act(() => rerender({ markerOpState: succeededAdd("V1") }));

    expect(result.current.adoptState.status).toBe("idle");
    expect(result.current.editingLocked).toBe(false);
    expect(view.state.doc.toString()).toBe(`${BASE_CONTENT} v1`);
  });
});

describe("useMarkerOpAdopt — the adopt callback (#1461 U5.2)", () => {
  it("adopt returning \"failed\" is a failed adopt (lock held, no announcement); Retry calls it again and lands once it returns \"adopted\"", () => {
    const { store, resolveTrySilentRefresh } = makeCoupledFakeDocReadStore({
      status: "loaded",
      ws: WS,
      path: PATH,
      content: BASE_CONTENT,
      markers: [],
      degradedCount: 0,
      orphanedCount: 0,
      versionId: "V0",
      contentHash: "",
    });
    // A surface-agnostic adopter (DocumentView re-projects ProseMirror here):
    // the hook must judge success only by its return value.
    let live = false;
    const adopted: string[] = [];
    const adopt = vi.fn((content: string): MarkerAdoptOutcome => {
      if (!live) return "failed";
      adopted.push(content);
      return "adopted";
    });

    const { result, rerender } = renderHook<MarkerOpAdoptResult, { markerOpState: MarkerOpState }>(
      ({ markerOpState }) => useMarkerOpAdopt({ docReadStore: store, markerOpState, adopt }),
      { initialProps: { markerOpState: idleOp } }
    );

    act(() => rerender({ markerOpState: succeededAdd("V1") }));
    act(() => {
      resolveTrySilentRefresh({
        status: "loaded",
        ws: WS,
        path: PATH,
        content: `${BASE_CONTENT} v1`,
        markers: [],
        degradedCount: 0,
        orphanedCount: 0,
        versionId: "V1",
        contentHash: "",
      });
    });

    expect(adopt).toHaveBeenCalledWith(`${BASE_CONTENT} v1`);
    expect(adopted).toEqual([]);
    expect(result.current.adoptState).toMatchObject({ status: "failed", baseVersionId: "V0" });
    expect(result.current.editingLocked).toBe(true);
    expect(result.current.justAdoptedOpKind).toBeNull();

    live = true;
    act(() => result.current.retry());

    expect(adopted).toEqual([`${BASE_CONTENT} v1`]);
    expect(result.current.adoptState.status).toBe("idle");
    expect(result.current.editingLocked).toBe(false);
    expect(result.current.justAdoptedOpKind).toBe("add");
  });
});

describe("useMarkerOpAdopt — a deferred adopt (#1461 U5: the surface holds unsaved bytes)", () => {
  const loaded = (content: string, versionId: string): DocReadState => ({
    status: "loaded",
    ws: WS,
    path: PATH,
    content,
    markers: [],
    degradedCount: 0,
    orphanedCount: 0,
    versionId,
    contentHash: "",
  });

  it("settles to idle without adopting: lock released, no announcement, no failed state, no retry; a later store move never re-adopts", () => {
    const { store, setState, resolveTrySilentRefresh } = makeCoupledFakeDocReadStore(loaded(BASE_CONTENT, "V0"));
    const adopt = vi.fn((_content: string): MarkerAdoptOutcome => "deferred");
    const { result, rerender } = renderHook<MarkerOpAdoptResult, { markerOpState: MarkerOpState }>(
      ({ markerOpState }) => useMarkerOpAdopt({ docReadStore: store, markerOpState, adopt, pendingTimeoutMs: 50 }),
      { initialProps: { markerOpState: idleOp } }
    );

    act(() => rerender({ markerOpState: succeededAdd("V1") }));
    expect(result.current.editingLocked).toBe(true);
    act(() => resolveTrySilentRefresh(loaded(`${BASE_CONTENT} v1`, "V1")));

    expect(adopt).toHaveBeenCalledTimes(1);
    expect(adopt).toHaveBeenCalledWith(`${BASE_CONTENT} v1`);
    expect(result.current.adoptState).toEqual({ status: "idle" });
    expect(result.current.editingLocked).toBe(false);
    expect(result.current.justAdoptedOpKind).toBeNull();

    // retry() is a no-op outside "failed"; the same op is never re-adopted,
    // even when the store moves on.
    act(() => result.current.retry());
    act(() => setState(loaded(`${BASE_CONTENT} v2`, "V2")));
    act(() => rerender({ markerOpState: succeededAdd("V1") }));
    expect(adopt).toHaveBeenCalledTimes(1);
    expect(result.current.adoptState).toEqual({ status: "idle" });
    expect(result.current.editingLocked).toBe(false);
    expect(result.current.justAdoptedOpKind).toBeNull();
  });

  it("a genuine fetch failure is still a failed adopt; its Retry, meeting unsaved bytes, defers and releases the lock", async () => {
    const { store, resolveTrySilentRefresh } = makeCoupledFakeDocReadStore(loaded(BASE_CONTENT, "V0"));
    const adopt = vi.fn((_content: string): MarkerAdoptOutcome => "deferred");
    const { result, rerender } = renderHook<MarkerOpAdoptResult, { markerOpState: MarkerOpState }>(
      ({ markerOpState }) => useMarkerOpAdopt({ docReadStore: store, markerOpState, adopt }),
      { initialProps: { markerOpState: idleOp } }
    );

    act(() => rerender({ markerOpState: succeededAdd("V1") }));
    await act(async () => {
      resolveTrySilentRefresh(null);
      await Promise.resolve();
    });
    expect(result.current.adoptState).toMatchObject({ status: "failed", baseVersionId: "V0" });
    expect(result.current.editingLocked).toBe(true);
    expect(adopt).not.toHaveBeenCalled();

    act(() => result.current.retry());
    act(() => resolveTrySilentRefresh(loaded(`${BASE_CONTENT} v1`, "V1")));
    expect(adopt).toHaveBeenCalledTimes(1);
    expect(result.current.adoptState).toEqual({ status: "idle" });
    expect(result.current.editingLocked).toBe(false);
    expect(result.current.justAdoptedOpKind).toBeNull();
  });

  it("fails closed: an outcome that is not exactly \"adopted\" or \"deferred\" is a failed adopt", () => {
    const { store, resolveTrySilentRefresh } = makeCoupledFakeDocReadStore(loaded(BASE_CONTENT, "V0"));
    // A stale boolean adopter (the pre-U5 contract) must never read as success.
    const adopt = vi.fn((_content: string) => false as unknown as MarkerAdoptOutcome);
    const { result, rerender } = renderHook<MarkerOpAdoptResult, { markerOpState: MarkerOpState }>(
      ({ markerOpState }) => useMarkerOpAdopt({ docReadStore: store, markerOpState, adopt }),
      { initialProps: { markerOpState: idleOp } }
    );
    act(() => rerender({ markerOpState: succeededAdd("V1") }));
    act(() => resolveTrySilentRefresh(loaded(`${BASE_CONTENT} v1`, "V1")));
    expect(result.current.adoptState).toMatchObject({ status: "failed" });
    expect(result.current.editingLocked).toBe(true);
    expect(result.current.justAdoptedOpKind).toBeNull();
  });
});
