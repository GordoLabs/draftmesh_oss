// Multi-workspace tree store (WEB-007).
//
// Decision: one DocsStore instance per expanded workspace, owned by a thin
// registry (Map<ws, DocsStore>). Rationale: docs-store.ts already implements
// the per-workspace state machine we need (lazy first page on open(), opaque-
// cursor loadMore() to null, generation stale-drop, AbortController cancel,
// seenPaths de-dupe, { docs:[], nextCursor:null } = loaded-empty success,
// envelope-vs-unreachable failure). Rebuilding a multi-ws store would re-derive
// the wire contract — forbidden. The registry holds one store per workspace so
// multiple workspaces expand concurrently with independent page loads and no
// cross-workspace bleed (each store has its own generation/controller). This
// satisfies the concurrency NFR (§66) and pagination NFR (§67).
//
// ensureWorkspace(ws):
//   - First call: createDocsStore, store it, call open(ws) once, emit
//     web.tree.expand, notify registry subscribers.
//   - Subsequent calls: return the existing store — no second GET. Disclosure
//     churn issues no extra network (collapse/re-expand never destroys the store).
//
// Registry subscribers fire when the set of known workspaces changes (not on
// per-ws doc-list changes; callers subscribe to each DocsStore independently).
//
// Telemetry: opaque ws id + event discriminant ("expand"). Per-page counts and
// latency are emitted by docs-store via web.docs.list — no duplication here.
// NEVER paths, folder names, workspace path.

import type { DaemonRequest } from "../connection/connection-store";
import {
  bucketDocCount,
  noopTelemetry,
  type TagsFor,
  type Telemetry,
  type WebTelemetryEvent,
} from "../connection/telemetry";
import { createDocsStore, type DocsStore } from "./docs-store";

export interface DocTreeStore {
  /**
   * Returns the per-ws DocsStore, creating and opening (first page) on first
   * call. Idempotent: subsequent calls return the existing store without
   * issuing a second GET.
   */
  ensureWorkspace(ws: string): DocsStore;

  /**
   * The DocsStore for an already-expanded workspace, or undefined.
   * Unlike ensureWorkspace, this never creates or opens a new store.
   */
  getWorkspace(ws: string): DocsStore | undefined;

  /**
   * Subscribe to changes in the registry set (fires when a new workspace is
   * first ensured — not on per-ws doc-list updates). Returns an unsubscribe fn.
   */
  subscribe(listener: () => void): () => void;
}

export interface DocTreeStoreDeps {
  request: DaemonRequest;
  telemetry?: Telemetry;
  /** Passed through to each createDocsStore (tests use small values). */
  pageSize?: number;
  /** Abort timeout per page fetch in ms. */
  timeoutMs?: number;
}

export function createDocTreeStore(deps: DocTreeStoreDeps): DocTreeStore {
  const telemetry = deps.telemetry ?? noopTelemetry;

  /** Keyed by opaque workspace id. */
  const stores = new Map<string, DocsStore>();
  const listeners = new Set<() => void>();

  function notify(): void {
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // Subscriber errors are swallowed to preserve store integrity.
      }
    }
  }

  /** Swallow telemetry errors so they never corrupt state transitions. */
  function safeEmit<E extends WebTelemetryEvent>(event: E, tags?: TagsFor<E>): void {
    try {
      telemetry.emit(event, tags as TagsFor<E>);
    } catch {
      // intentionally swallowed
    }
  }

  function ensureWorkspace(ws: string): DocsStore {
    const existing = stores.get(ws);
    if (existing !== undefined) return existing;

    // First expansion: create a dedicated store, issue exactly one open() call
    // (the single first-expand GET), emit telemetry, notify registry subscribers.
    const store = createDocsStore({
      request: deps.request,
      telemetry: deps.telemetry,
      pageSize: deps.pageSize,
      timeoutMs: deps.timeoutMs,
    });
    stores.set(ws, store);

    // Emit before open() so the event fires even if open() is synchronously
    // fast (no re-entrancy issue; safeEmit swallows any exception).
    // Per-page counts / latency are already covered by web.docs.list from
    // docs-store, so web.tree.expand only captures the expand gesture.
    safeEmit("web.tree.expand", {
      ws, // opaque HOST-002 id only — NEVER a path
      event: "expand",
    });

    // open() never rejects (see docs-store.ts contract).
    void store.open(ws);

    // Notify registry subscribers that a new workspace was added.
    notify();

    return store;
  }

  function getWorkspace(ws: string): DocsStore | undefined {
    return stores.get(ws);
  }

  return {
    ensureWorkspace,
    getWorkspace,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

// Re-export bucketDocCount so callers (e.g. tests) can use it without a
// separate telemetry import when working with tree telemetry.
export { bucketDocCount };
