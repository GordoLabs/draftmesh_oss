// Read store + state machine for the opaque-document viewer shell (#141).
//
// A binary-format document never has a string representation on this surface:
// the plain doc GET returns the bounded #139 metadata envelope
// `{ encoding: "binary", byteSize, versionId, contentHash }` — never bytes —
// and bytes travel only through the `?raw=1` door, fetched LAZILY: only when a
// renderer is registered for the format (or Download is clicked, which lives
// in workspaces/doc-download.ts and does its own fetch). A multi-MB file with
// no renderer costs one small JSON round-trip to open.
//
// The state machine is a pure reducer (`reduceOpaqueView`) so every transition
// is unit-testable without a fetch in sight; the store dispatches events into
// it from the network/chunk callbacks. The fallback discipline is deliberate:
// a NETWORK failure fetching bytes is transient and gets a retry
// ("load_error"), while every RENDERER-side failure — no entry, chunk load
// rejected, render threw — collapses to the identical "fallback" state ("No
// preview for this file type" + Download): never a decode error, never bytes
// as text.
//
// Stale-drop mirrors doc-read-store: a generation counter increments on every
// open(); events from a superseded open are dropped silently.

import type { Capability, DocFormat } from "@draftmesh/contracts";
import { formatDescriptorForPath, isErrorEnvelope } from "@draftmesh/contracts";
import type { DaemonRequest } from "../connection/connection-store";
import { docReadPath, parseBinaryDocReadBody, readCapabilityHeader } from "../workspaces/doc-read-store";
import { docRawPath } from "../workspaces/doc-download";
import type { ListFailure } from "../workspaces/list-failure";
import type { OpaqueRendererComponent, OpaqueRendererLoader } from "./renderer-registry";
import { opaqueRendererFor } from "./renderer-registry";

/** The #139 metadata envelope, as the shell consumes it. */
export interface OpaqueDocMeta {
  byteSize: number;
  versionId: string;
  contentHash: string;
  /**
   * Issue #1185: the share-grant ceiling this read was authorized at, from the
   * doc GET's `x-dm-capability` echo — the same advisory header DocumentView
   * caps its affordances with. Absent for an owner, every local-daemon read
   * and an older host: then nothing is capped. Display only, never a boundary.
   */
  capability?: Capability;
}

export type OpaqueViewState =
  | { phase: "idle" }
  | { phase: "meta_loading"; ws: string; path: string }
  | { phase: "meta_failed"; ws: string; path: string; failure: ListFailure }
  | {
      /**
       * The uniform renderer-side terminal: absent renderer, chunk-load
       * rejection and render/parse failure all land here, identically —
       * "No preview for this file type" + Download, no error text, no codes.
       */
      phase: "fallback";
      ws: string;
      path: string;
      meta: OpaqueDocMeta;
    }
  | {
      /** Bytes fetch and renderer chunk load run in parallel; either may land first. */
      phase: "preview_loading";
      ws: string;
      path: string;
      meta: OpaqueDocMeta;
      bytes: Uint8Array | null;
      renderer: OpaqueRendererComponent | null;
    }
  | {
      /** The BYTES fetch failed (network) — transient, so Retry + Download. */
      phase: "load_error";
      ws: string;
      path: string;
      meta: OpaqueDocMeta;
      renderer: OpaqueRendererComponent | null;
    }
  | {
      phase: "ready";
      ws: string;
      path: string;
      meta: OpaqueDocMeta;
      bytes: Uint8Array;
      renderer: OpaqueRendererComponent;
    };

export type OpaqueViewEvent =
  | { type: "open"; ws: string; path: string }
  | { type: "meta_failed"; failure: ListFailure }
  | { type: "meta_loaded"; meta: OpaqueDocMeta; rendererRegistered: boolean }
  | { type: "bytes_loaded"; bytes: Uint8Array }
  | { type: "bytes_failed" }
  | { type: "renderer_loaded"; renderer: OpaqueRendererComponent }
  | { type: "renderer_failed" }
  | { type: "render_failed" }
  | { type: "retry_bytes" };

/**
 * The #141 D3 state machine, pure. Unknown state/event combinations return the
 * state unchanged — defensive, so a late-arriving event can never corrupt a
 * terminal state.
 */
export function reduceOpaqueView(
  state: OpaqueViewState,
  event: OpaqueViewEvent
): OpaqueViewState {
  if (event.type === "open") {
    return { phase: "meta_loading", ws: event.ws, path: event.path };
  }
  switch (state.phase) {
    case "meta_loading": {
      if (event.type === "meta_failed") {
        return { phase: "meta_failed", ws: state.ws, path: state.path, failure: event.failure };
      }
      if (event.type === "meta_loaded") {
        // No registry entry → fallback with NO byte fetch (INV-5).
        if (!event.rendererRegistered) {
          return { phase: "fallback", ws: state.ws, path: state.path, meta: event.meta };
        }
        return {
          phase: "preview_loading",
          ws: state.ws,
          path: state.path,
          meta: event.meta,
          bytes: null,
          renderer: null,
        };
      }
      return state;
    }
    case "preview_loading": {
      if (event.type === "bytes_loaded") {
        if (state.renderer !== null) {
          return {
            phase: "ready",
            ws: state.ws,
            path: state.path,
            meta: state.meta,
            bytes: event.bytes,
            renderer: state.renderer,
          };
        }
        return { ...state, bytes: event.bytes };
      }
      if (event.type === "renderer_loaded") {
        if (state.bytes !== null) {
          return {
            phase: "ready",
            ws: state.ws,
            path: state.path,
            meta: state.meta,
            bytes: state.bytes,
            renderer: event.renderer,
          };
        }
        return { ...state, renderer: event.renderer };
      }
      if (event.type === "bytes_failed") {
        return {
          phase: "load_error",
          ws: state.ws,
          path: state.path,
          meta: state.meta,
          renderer: state.renderer,
        };
      }
      if (event.type === "renderer_failed") {
        return { phase: "fallback", ws: state.ws, path: state.path, meta: state.meta };
      }
      return state;
    }
    case "load_error": {
      if (event.type === "retry_bytes") {
        return {
          phase: "preview_loading",
          ws: state.ws,
          path: state.path,
          meta: state.meta,
          bytes: null,
          renderer: state.renderer,
        };
      }
      // The chunk load may still be in flight when the bytes fetch fails.
      if (event.type === "renderer_loaded") {
        return { ...state, renderer: event.renderer };
      }
      if (event.type === "renderer_failed") {
        return { phase: "fallback", ws: state.ws, path: state.path, meta: state.meta };
      }
      return state;
    }
    case "ready": {
      // The error boundary around the preview slot reports a render throw —
      // same fallback as every other renderer-side failure (INV-4).
      if (event.type === "render_failed") {
        return { phase: "fallback", ws: state.ws, path: state.path, meta: state.meta };
      }
      return state;
    }
    default:
      return state;
  }
}

export interface OpaqueDocStore {
  getState(): OpaqueViewState;
  subscribe(listener: () => void): () => void;
  /** Load metadata for the binary doc; lazily fetch bytes + renderer chunk. Never rejects. */
  open(ws: string, path: string): Promise<void>;
  /** meta_failed → re-open; load_error → re-fetch bytes only. No-op otherwise. */
  retry(): void;
  /** The preview error boundary caught a render throw — collapse to fallback. */
  renderFailed(): void;
}

export interface OpaqueDocStoreDeps {
  request: DaemonRequest;
  /**
   * Injectable for tests; defaults to the module registry. The format key is
   * derived from the path's descriptor — the store is only ever mounted for
   * paths whose descriptor says `encoding: "binary"` (the D1 routing seam).
   */
  rendererFor?: (format: DocFormat) => OpaqueRendererLoader | undefined;
  /** Abort each fetch after this many ms (default 10000 — binary docs can be multi-MB). */
  timeoutMs?: number;
}

export function createOpaqueDocStore(deps: OpaqueDocStoreDeps): OpaqueDocStore {
  const rendererFor = deps.rendererFor ?? opaqueRendererFor;
  const timeoutMs = deps.timeoutMs ?? 10000;

  let state: OpaqueViewState = { phase: "idle" };
  const listeners = new Set<() => void>();

  let generation = 0;
  let activeController: AbortController | null = null;

  function dispatch(gen: number, event: OpaqueViewEvent): void {
    if (gen !== generation) return; // stale — a newer open() owns the state
    state = reduceOpaqueView(state, event);
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // Subscriber errors are swallowed to preserve state-machine integrity.
      }
    }
  }

  async function fetchBytes(gen: number, ws: string, path: string): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await deps.request(docRawPath(ws, path), {
        signal: controller.signal,
        cache: "no-store",
      });
      if (!res.ok) {
        dispatch(gen, { type: "bytes_failed" });
        return;
      }
      const buffer = await res.arrayBuffer();
      dispatch(gen, { type: "bytes_loaded", bytes: new Uint8Array(buffer) });
    } catch {
      dispatch(gen, { type: "bytes_failed" });
    } finally {
      clearTimeout(timer);
    }
  }

  function loadRendererChunk(gen: number, load: OpaqueRendererLoader): void {
    // A rejected chunk load is a renderer-side failure → fallback, never an
    // error screen (INV-4). A resolved module missing its default export is
    // the same class.
    void Promise.resolve()
      .then(load)
      .then((mod) => {
        if (typeof mod?.default !== "function") {
          dispatch(gen, { type: "renderer_failed" });
          return;
        }
        dispatch(gen, { type: "renderer_loaded", renderer: mod.default });
      })
      .catch(() => {
        dispatch(gen, { type: "renderer_failed" });
      });
  }

  async function doOpen(ws: string, path: string): Promise<void> {
    generation += 1;
    const gen = generation;
    activeController?.abort();
    const controller = new AbortController();
    activeController = controller;

    dispatch(gen, { type: "open", ws, path });

    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    try {
      res = await deps.request(docReadPath(ws, path), {
        signal: controller.signal,
        cache: "no-store",
      });
    } catch {
      clearTimeout(timer);
      dispatch(gen, { type: "meta_failed", failure: { kind: "unreachable" } });
      return;
    }

    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    } finally {
      clearTimeout(timer);
    }

    if (!res.ok) {
      const failure: ListFailure = isErrorEnvelope(body)
        ? { kind: "envelope", envelope: body }
        : { kind: "unreachable" };
      dispatch(gen, { type: "meta_failed", failure });
      return;
    }

    const envelope = parseBinaryDocReadBody(body);
    if (envelope === null) {
      // The daemon answered but not with the binary envelope — the D1 routing
      // seam should make this unreachable, so it is a malformed response, not
      // a fallback (falling back would hide a real wiring bug behind "no
      // preview").
      dispatch(gen, { type: "meta_failed", failure: { kind: "malformed-response" } });
      return;
    }
    const capability = readCapabilityHeader(res);
    const meta: OpaqueDocMeta = { ...envelope, ...(capability !== null ? { capability } : {}) };

    const format = formatDescriptorForPath(path)?.format;
    const loader = format === undefined ? undefined : rendererFor(format);
    dispatch(gen, { type: "meta_loaded", meta, rendererRegistered: loader !== undefined });
    if (loader === undefined) return; // fallback — no byte fetch (INV-5)

    loadRendererChunk(gen, loader);
    await fetchBytes(gen, ws, path);
  }

  function open(ws: string, path: string): Promise<void> {
    return doOpen(ws, path).catch(() => {
      dispatch(generation, { type: "meta_failed", failure: { kind: "unreachable" } });
    });
  }

  function retry(): void {
    if (state.phase === "meta_failed") {
      void open(state.ws, state.path);
      return;
    }
    if (state.phase === "load_error") {
      const gen = generation;
      const { ws, path } = state;
      dispatch(gen, { type: "retry_bytes" });
      void fetchBytes(gen, ws, path);
    }
  }

  return {
    getState: () => state,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    open,
    retry,
    renderFailed(): void {
      dispatch(generation, { type: "render_failed" });
    },
  };
}
