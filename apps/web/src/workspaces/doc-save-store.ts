// Document save state machine for WEB-004 (edit + optimistic save).
//
// save(ws, path, buffer, baseVersionId):
//   PUT /v1/workspaces/{ws}/docs/{path} → saving → saved | stale | failed.
//
// Binding invariant: unsaved edits are NEVER discarded. The store holds
// `buffer` on every non-idle/non-saved branch so the caller can always read
// back the bytes that were in flight or rejected. On 200 the store reports the
// new versionId so the caller can advance its held base. On 412 the store
// transitions to `stale` and keeps the buffer — the caller reloads latest and
// presents a "Save my version" affordance. On any other failure the store
// transitions to `failed` and keeps the buffer for a retry.
//
// Inflight dedup: a second save() call while one is in flight returns the
// same promise — rapid saves never overlap a stale base. A call whose bytes
// equal the bytes already in flight for that document (issue #1479: a mode
// switch flushing over an autosave) joins that save instead of queueing an
// identical follow-up PUT, which would mint a redundant version.
//
// Generation counter: reset() bumps the generation so a late response from a
// save issued before a doc-switch is dropped silently (no state bleed onto the
// new document). reset() is called by ProtectedShell in onOpenDoc and
// onBackToDocs before docReadStore.open().
//
// Git vocabulary never user-facing: we say "version" / "moved ahead" /
// "catching up" — never commit/branch/merge/oid/sha.

import { isErrorEnvelope } from "@draftmesh/contracts";
import type { DaemonRequest } from "../connection/connection-store";
import {
  noopTelemetry,
  type TagsFor,
  type Telemetry,
  type WebTelemetryEvent,
} from "../connection/telemetry";
import type { ListFailure } from "./list-failure";
import { fitsKeepalive } from "./keepalive";
import { encodeSaveBody } from "./gzip-save";
import { docReadPath } from "./doc-read-store";

// Re-export as an alias so save tests read clearly while sharing the same URL.
export const docSavePath = docReadPath;

// WEB-018: telemetry-only discriminant for what initiated a save. NEVER part
// of the wire body (the PUT body is always { content, baseVersionId }) — this
// is threaded through only as far as the `web.doc.save` telemetry tags so we
// can distinguish manual saves from idle auto-saves. All seven triggers are
// live: "manual" and "auto" are idle/explicit saves; "blur" / "surface_switch"
// / "navigate" / "beforeunload" are the lifecycle-edge force-saves emitted by
// the document view; "combine" is the explicit reconcile save made from the
// disk-conflict combine view (storage#281).
export type SaveTrigger =
  | "manual"
  | "auto"
  | "blur"
  | "surface_switch"
  | "navigate"
  | "beforeunload"
  | "hidden"
  // The explicit reconcile save made by "Apply combined version" (storage#281).
  | "combine";

export type DocSaveState =
  | { status: "idle" }
  | { status: "saving"; ws: string; path: string; buffer: string; baseVersionId: string }
  | {
      // buffer = the bytes that were actually PUT and persisted (not the live edit buffer).
      // The component compares against this — not the live textarea — to determine dirty.
      status: "saved";
      ws: string;
      path: string;
      versionId: string;
      buffer: string;
      // Markers-stripped content hash of `buffer`, as computed by the daemon
      // (feat-2026-07-16-signoff D2: the daemon is the sole hash authority —
      // web never computes its own). Lenient default "" when an older daemon
      // omits the field — "" means "no comparison possible", never "stale".
      contentHash: string;
      // Issue #1102: the host re-stamped markers that arrived as bytes, so
      // what it stored differs from `buffer`; the view re-reads to adopt it.
      restamped?: true;
      // Issue #1295: the host moved table-row comment/question anchors to the
      // row line this save rewrote, so what it stored differs from `buffer`;
      // the view re-reads to adopt it. Absent when nothing moved.
      reanchoredMarkers?: ReanchoredMarker[];
    }
  | {
      // 412 precondition_failed: buffer kept, latest must be fetched by the UI.
      status: "stale";
      ws: string;
      path: string;
      buffer: string;
      failure: ListFailure;
    }
  | {
      // 413 / 400 / 500 / transport: buffer kept for retry.
      status: "failed";
      ws: string;
      path: string;
      buffer: string;
      failure: ListFailure;
    };

/**
 * Issue #1295: one marker whose anchor the host moved to a table row line the
 * save rewrote. Only `markerId` is required; the rest is carried when the host
 * sends it as a string.
 */
export interface ReanchoredMarker {
  markerId: string;
  type?: string;
  from?: string;
  to?: string;
}

export interface DocSaveStore {
  getState(): DocSaveState;
  subscribe(listener: () => void): () => void;
  /**
   * PUT the buffer to the daemon. Never rejects. Deduped — a second call while
   * one is in flight joins the same chain so saves never overlap a stale base.
   * A call for the bytes already in flight (same document) queues nothing:
   * it awaits that save and supersedes any older queued bytes (#1479).
   * The promise settles after any queued follow-up has settled too. Callers
   * that must act on the saved bytes may then inspect getState(), rather than
   * mistaking the first request's completion for the queue being drained.
   * `trigger` (default "manual") is telemetry-only — it never changes the wire
   * body, only the `web.doc.save` tags.
   */
  save(
    ws: string,
    path: string,
    buffer: string,
    baseVersionId: string,
    trigger?: SaveTrigger
  ): Promise<void>;
  /**
   * Reset the store to idle and abort any in-flight request. Call this before
   * opening a new document so late responses can't bleed state across docs.
   */
  reset(): void;
}

export interface DocSaveStoreDeps {
  request: DaemonRequest;
  /** Advertised by the connected host; absent on older hosts. */
  documentSaveGzip?: boolean;
  telemetry?: Telemetry;
  /** Abort the PUT after this many ms (default 5000). */
  timeoutMs?: number;
}

/**
 * Validate-then-use parse of a PUT /v1/workspaces/{ws}/docs/{path} 200 body.
 * Returns null when the body is unusable (triggers unreachable failure).
 */
export function parseSaveBody(
  raw: unknown
): {
  versionId: string;
  contentHash: string;
  restamped?: true;
  reanchoredMarkers?: ReanchoredMarker[];
} | null {
  if (raw === null || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec["versionId"] !== "string") return null;
  const rawContentHash = rec["contentHash"];
  const contentHash = typeof rawContentHash === "string" ? rawContentHash : "";
  const reanchoredMarkers = parseReanchoredMarkers(rec["reanchoredMarkers"]);
  return {
    versionId: rec["versionId"] as string,
    contentHash,
    ...(rec["restamped"] === true ? { restamped: true as const } : {}),
    ...(reanchoredMarkers.length > 0 ? { reanchoredMarkers } : {}),
  };
}

/** Lenient parse of the #1295 `reanchoredMarkers` field: malformed items are dropped. */
function parseReanchoredMarkers(raw: unknown): ReanchoredMarker[] {
  if (!Array.isArray(raw)) return [];
  const out: ReanchoredMarker[] = [];
  for (const item of raw as unknown[]) {
    if (item === null || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const markerId = rec["markerId"];
    if (typeof markerId !== "string") continue;
    const type = rec["type"];
    const from = rec["from"];
    const to = rec["to"];
    out.push({
      markerId,
      ...(typeof type === "string" ? { type } : {}),
      ...(typeof from === "string" ? { from } : {}),
      ...(typeof to === "string" ? { to } : {}),
    });
  }
  return out;
}

export function createDocSaveStore(deps: DocSaveStoreDeps): DocSaveStore {
  const telemetry = deps.telemetry ?? noopTelemetry;
  const timeoutMs = deps.timeoutMs ?? 5000;

  let state: DocSaveState = { status: "idle" };
  const listeners = new Set<() => void>();

  let generation = 0;
  let inflight: Promise<void> | null = null;

  // Coalescing slot for the in-flight save's epoch. A second save() while one is
  // in flight records the latest args here; it fires after the current save
  // settles (newest bytes supersede older queued ones). The slot is captured by
  // the running chain's closure — not read back out of module state at settle
  // time — so a reset() that starts a new epoch (doc switch) cannot drop the
  // LEAVING doc's queued bytes: the detached chain still flushes them durably
  // (WEB-019 navigation durability), while the new document gets a fresh slot.
  interface PendingSave {
    ws: string;
    path: string;
    buffer: string;
    baseVersionId: string;
    trigger: SaveTrigger;
  }
  interface SaveSlot {
    /** The request this slot's chain has in flight (#1479: an identical save joins it). */
    readonly inFlight: { ws: string; path: string; buffer: string };
    pending: PendingSave | null;
  }
  let currentSlot: SaveSlot | null = null;

  function setState(next: DocSaveState): void {
    state = next;
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // Subscriber errors are swallowed to preserve state-machine integrity.
      }
    }
  }

  /** Swallow telemetry errors so observers never corrupt state transitions. */
  function safeEmit<E extends WebTelemetryEvent>(event: E, tags?: TagsFor<E>): void {
    try {
      telemetry.emit(event, tags as TagsFor<E>);
    } catch {
      // intentionally swallowed
    }
  }

  async function doSave(
    ws: string,
    path: string,
    buffer: string,
    baseVersionId: string,
    trigger: SaveTrigger,
    chainGen: number
  ): Promise<{ advanced: string | null }> {
    // `live` reflects whether this call still belongs to the current epoch at the
    // instant we're about to touch UI state. It's re-checked at every setState/
    // telemetry site (never cached) because a reset() can land in the gap between
    // any two awaits below. A detached (post-reset) call — the leaving doc's
    // durable flush — must still compute and return the correct `advanced`
    // result so its caller (runChain) can rebase a queued follow-up; it just
    // must never write that result into the shared `state`/telemetry that the
    // newly-opened document now owns.
    const live = (): boolean => chainGen === generation;

    if (live()) {
      setState({ status: "saving", ws, path, buffer, baseVersionId });
      safeEmit("web.doc.save", { ws, event: "attempt", trigger });
    }
    const startedAt = Date.now();

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    let res: Response;
    try {
      const json = JSON.stringify({ content: buffer, baseVersionId });
      // The lifecycle calls must dispatch immediately while the page still
      // exists. Compression is buffered and only used for ordinary saves.
      const encoded = deps.documentSaveGzip === true && (trigger === "auto" || trigger === "manual")
        ? await encodeSaveBody(json, {
            documentSaveGzip: true,
            trigger,
            signal: controller.signal,
          })
        : { body: json, headers: { "Content-Type": "application/json" } };
      if (controller.signal.aborted) throw new Error("save aborted before dispatch");
      res = await deps.request(docSavePath(ws, path), {
        method: "PUT",
        // DaemonRequest's public JSON callers take string bodies. This one
        // negotiated route also accepts binary BodyInit at runtime; keep the
        // narrow capability here instead of widening every request caller.
        body: encoded.body as string,
        headers: encoded.headers,
        signal: controller.signal,
        ...(fitsKeepalive(encoded.body) ? { keepalive: true } : {}),
      });
    } catch {
      clearTimeout(timer);
      if (live()) {
        setState({ status: "failed", ws, path, buffer, failure: { kind: "unreachable" } });
        safeEmit("web.doc.save", {
          ws,
          event: "error",
          errorCode: "unreachable",
          editsPreserved: true,
          trigger,
        });
      }
      return { advanced: null };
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
      if (isErrorEnvelope(body)) {
        if (body.code === "precondition_failed") {
          if (live()) {
            setState({
              status: "stale",
              ws,
              path,
              buffer,
              failure: { kind: "envelope", envelope: body },
            });
            safeEmit("web.doc.save", { ws, event: "stale", editsPreserved: true, trigger });
          }
        } else if (live()) {
          setState({
            status: "failed",
            ws,
            path,
            buffer,
            failure: { kind: "envelope", envelope: body },
          });
          safeEmit("web.doc.save", {
            ws,
            event: "error",
            errorCode: body.code,
            editsPreserved: true,
            trigger,
          });
        }
      } else if (live()) {
        setState({ status: "failed", ws, path, buffer, failure: { kind: "unreachable" } });
        safeEmit("web.doc.save", {
          ws,
          event: "error",
          errorCode: "unreachable",
          editsPreserved: true,
          trigger,
        });
      }
      return { advanced: null };
    }

    const parsed = parseSaveBody(body);
    if (parsed === null) {
      if (live()) {
        setState({ status: "failed", ws, path, buffer, failure: { kind: "unreachable" } });
        safeEmit("web.doc.save", {
          ws,
          event: "error",
          errorCode: "unreachable",
          editsPreserved: true,
          trigger,
        });
      }
      return { advanced: null };
    }

    if (live()) {
      setState({
        status: "saved",
        ws,
        path,
        versionId: parsed.versionId,
        buffer,
        contentHash: parsed.contentHash,
        ...(parsed.restamped === true ? { restamped: true as const } : {}),
        ...(parsed.reanchoredMarkers !== undefined
          ? { reanchoredMarkers: parsed.reanchoredMarkers }
          : {}),
      });
      safeEmit("web.doc.save", {
        ws,
        event: "success",
        latencyMs: Date.now() - startedAt,
        trigger,
      });
    }
    return { advanced: parsed.versionId };
  }

  function runChain(
    ws: string,
    path: string,
    buffer: string,
    baseVersionId: string,
    trigger: SaveTrigger,
    chainGen: number,
    slot: SaveSlot
  ): Promise<void> {
    return doSave(ws, path, buffer, baseVersionId, trigger, chainGen)
      .then(
        (result) => result,
        () => {
          // doSave is written to never throw; this is the last-resort net. Only
          // surface the failure on the live epoch — a detached (post-reset) chain
          // must never write UI state onto the newly-opened document.
          if (chainGen === generation) {
            setState({ status: "failed", ws, path, buffer, failure: { kind: "unreachable" } });
            safeEmit("web.doc.save", {
              ws,
              event: "error",
              errorCode: "unreachable",
              editsPreserved: true,
              trigger,
            });
          }
          return { advanced: null } as { advanced: string | null };
        }
      )
      .then(async (result) => {
        // Only the current epoch owns the module coalescing state. A detached
        // chain (reset() bumped the generation while this save was in flight)
        // must NOT clear inflight/currentSlot — doing so would clobber the
        // newly-opened document's in-flight save.
        if (chainGen === generation) {
          inflight = null;
          currentSlot = null;
        }
        const followUp = slot.pending;
        slot.pending = null;
        if (followUp === null) return;
        if (chainGen === generation) {
          // Live epoch: fire the queued follow-up, preferring the base the settled
          // save advanced to (so a real daemon enforcing optimistic concurrency
          // won't reject it as stale), falling back to the queued base otherwise.
          const effectiveBase = result.advanced !== null ? result.advanced : followUp.baseVersionId;
          const nextSlot: SaveSlot = {
            inFlight: { ws: followUp.ws, path: followUp.path, buffer: followUp.buffer },
            pending: null,
          };
          currentSlot = nextSlot;
          inflight = runChain(
            followUp.ws,
            followUp.path,
            followUp.buffer,
            effectiveBase,
            followUp.trigger,
            chainGen,
            nextSlot
          );
          await inflight;
        } else if (result.advanced !== null) {
          // Detached epoch (leaving doc after navigation): durably flush the
          // leaving doc's final keystrokes, rebased onto the version the in-flight
          // save advanced to, WITHOUT touching the new document's state. We only
          // flush when the in-flight save actually advanced: re-PUTting a leaving
          // doc over a base the daemon already rejected would just 412 with no UI
          // to surface it.
          const nextSlot: SaveSlot = {
            inFlight: { ws: followUp.ws, path: followUp.path, buffer: followUp.buffer },
            pending: null,
          };
          await runChain(
            followUp.ws,
            followUp.path,
            followUp.buffer,
            result.advanced,
            followUp.trigger,
            chainGen,
            nextSlot
          );
        }
      });
  }

  function save(
    ws: string,
    path: string,
    buffer: string,
    baseVersionId: string,
    trigger: SaveTrigger = "manual"
  ): Promise<void> {
    if (inflight !== null && currentSlot !== null) {
      const running = currentSlot.inFlight;
      if (running.ws === ws && running.path === path && running.buffer === buffer) {
        // #1479: these exact bytes are already on the wire for this document.
        // Join that save rather than queue an identical PUT (a redundant
        // version). They are also the newest bytes, so an older queued
        // follow-up for this document is superseded, as any newer save would.
        const queued = currentSlot.pending;
        if (queued !== null && queued.ws === ws && queued.path === path) currentSlot.pending = null;
        return inflight;
      }
      // A save is already in flight. Record the latest args so a follow-up save
      // fires after the current one settles. Newest bytes supersede older queued ones.
      currentSlot.pending = { ws, path, buffer, baseVersionId, trigger };
      return inflight;
    }
    const slot: SaveSlot = { inFlight: { ws, path, buffer }, pending: null };
    const chainGen = generation;
    currentSlot = slot;
    inflight = runChain(ws, path, buffer, baseVersionId, trigger, chainGen, slot);
    return inflight;
  }

  function reset(): void {
    generation += 1;
    // WEB-019 (part B): do NOT abort the in-flight request here. A doc-switch
    // dispatches a "navigate"-triggered save for the LEAVING doc immediately
    // before calling reset() (see connection-screens.tsx loadDoc), and that PUT
    // must reach the daemon so the leaving doc's edit is durable even though the
    // UI has already rebound to the new document. The generation bump protects
    // the new doc: doSave's `chainGen !== generation` checks drop the leaving
    // save's result (success or 412) once it resolves, so it can never touch the
    // newly-opened doc's state. Any bytes the leaving doc queued while its save
    // was in flight are NOT dropped here: the in-flight chain captured its own
    // slot by closure and flushes those bytes durably after it settles. reset()
    // intentionally never aborts that request — the per-request timeout (see
    // `timer` in doSave()) still self-limits a hung request on its own.
    inflight = null;
    currentSlot = null;
    setState({ status: "idle" });
  }

  return {
    getState: () => state,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    save,
    reset,
  };
}
