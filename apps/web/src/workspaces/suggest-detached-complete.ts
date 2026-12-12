// Phase 2b typeover-drain fix: the doc-switch/unmount completion path for
// suggest-flush descriptors whose controller session ended before every
// queued descriptor was POSTed (pm-suggest-flush.ts's `takeRetained()`).
//
// This deliberately bypasses the MarkerOpStore state machine: by the time a
// doc switch or unmount hands descriptors here, that store (and the
// `use-marker-op-adopt.ts` hook watching it) already belongs to the NEXT
// document (or to nothing, on unmount) — routing a POST through it here
// would interleave its banner/lock state machine with whatever the new doc
// is doing with its own ops. Instead this issues a fresh GET for a current
// base (so the POST doesn't 412 against writes that landed after the
// descriptors were snapshotted) and POSTs directly via the raw `request`
// function, entirely out-of-band from any store.
//
// Sequential, best-effort, mostly no-retry: each descriptor is independent,
// and this path is bounded/fire-and-forget by design — a failure here means
// the user's suggestion never reached the daemon for the OLD document, which
// is surfaced via telemetry (there is no UI left mounted for that document to
// show a banner on). The ONE exception (the 412-retry fix below) is a 412 on
// the POST itself: this path's own fresh GET can race the SAME
// drain's own in-flight head landing a write after that GET but before this
// POST — one re-GET + re-POST re-syncs against that self-induced race;
// anything beyond a single retry is a genuine concurrent-writer conflict and
// stays best-effort.
import type { DaemonRequest } from "../connection/connection-store";
import { safeEmit, type Telemetry } from "../connection/telemetry";
import { payloadFromDescriptor } from "../editor/pm/pm-suggest-flush";
import type { SuggestPayloadDescriptor } from "../editor/pm/pm-suggest-payload";
import { docReadPath, parseDocReadBody } from "./doc-read-store";
import { markerOpPath } from "./marker-op-store";

type AttemptOutcome =
  | { ok: true }
  | { ok: false; stage: "read" }
  | { ok: false; stage: "network" }
  | { ok: false; stage: "post"; status: number };

/** One GET-then-POST attempt for a single descriptor. No retry logic here —
 *  the caller (`completeDetachedSuggestions`) owns the 412-only retry policy. */
async function attemptDetachedSuggestion(
  request: DaemonRequest,
  ws: string,
  path: string,
  descriptor: SuggestPayloadDescriptor
): Promise<AttemptOutcome> {
  let baseVersionId: string;
  try {
    // cache: "no-store" — mirrors doc-read-store.ts's own rationale: this
    // GET must reflect whatever landed most recently, never a browser-
    // cached copy of an earlier read of the same URL.
    const getRes = await request(docReadPath(ws, path), { cache: "no-store" });
    if (!getRes.ok) {
      console.error(
        `[suggest-detached-complete] refresh GET failed for ${ws}/${path}: HTTP ${getRes.status} — descriptor dropped`
      );
      return { ok: false, stage: "read" };
    }
    let body: unknown;
    try {
      body = await getRes.json();
    } catch {
      console.error(
        `[suggest-detached-complete] refresh GET for ${ws}/${path} returned unparseable JSON — descriptor dropped`
      );
      return { ok: false, stage: "read" };
    }
    const parsed = parseDocReadBody(body);
    if (parsed === null) {
      console.error(
        `[suggest-detached-complete] refresh GET for ${ws}/${path} had an unusable body — descriptor dropped`
      );
      return { ok: false, stage: "read" };
    }
    baseVersionId = parsed.versionId;
  } catch (err) {
    console.error(`[suggest-detached-complete] refresh GET threw for ${ws}/${path} — descriptor dropped`, err);
    return { ok: false, stage: "network" };
  }

  try {
    const postRes = await request(markerOpPath(ws, path), {
      method: "POST",
      body: JSON.stringify({
        baseVersionId,
        type: "suggestion",
        anchor: { quote: descriptor.anchor, spliceByteOffset: descriptor.spliceByteOffset },
        payload: payloadFromDescriptor(descriptor),
      }),
      headers: { "Content-Type": "application/json" },
    });
    if (!postRes.ok) {
      console.error(
        `[suggest-detached-complete] suggestion POST failed for ${ws}/${path}: HTTP ${postRes.status} — descriptor dropped`
      );
      return { ok: false, stage: "post", status: postRes.status };
    }
    return { ok: true };
  } catch (err) {
    console.error(`[suggest-detached-complete] suggestion POST threw for ${ws}/${path} — descriptor dropped`, err);
    return { ok: false, stage: "network" };
  }
}

/**
 * Completes each of `descriptors` against `ws`/`path` sequentially,
 * out-of-band from any MarkerOpStore. Never throws — every per-descriptor
 * failure is logged + telemetered and the loop continues to the next
 * descriptor (each is an independent, self-contained snapshot).
 */
export async function completeDetachedSuggestions(
  request: DaemonRequest,
  ws: string,
  path: string,
  descriptors: SuggestPayloadDescriptor[],
  telemetry?: Telemetry
): Promise<void> {
  for (const descriptor of descriptors) {
    let outcome = await attemptDetachedSuggestion(request, ws, path, descriptor);
    if (!outcome.ok && outcome.stage === "post" && outcome.status === 412) {
      // Retry exactly once, and ONLY for a 412 — a fresh re-GET re-syncs the
      // base against whatever landed in the race window; any failure on the
      // retry (412 again, or any other status/stage) falls through to the
      // ordinary telemetered drop below, same as every other failure this
      // module handles.
      outcome = await attemptDetachedSuggestion(request, ws, path, descriptor);
    }
    if (!outcome.ok) {
      safeEmit(telemetry, "web.suggest.flush_detached_failed", { stage: outcome.stage });
    }
  }
}
