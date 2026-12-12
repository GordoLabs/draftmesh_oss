// ---------------------------------------------------------------------------
// The closed set of web telemetry event names (OBS-002).
//
// These names used to be a union literal inside apps/web's telemetry.ts, which
// was fine while nothing but the browser ever read them. `POST
// /v1/diagnostics/events` changed that: the daemon now validates an incoming
// beacon's `name` against this set and rejects anything else, so the wire
// cannot become a free-form log-injection door. Two copies of the list would
// mean the daemon could start rejecting an event the web app legitimately
// emits — hence one array, in contracts, imported by both sides.
//
// apps/web derives its `WebTelemetryEvent` union from this array and keeps its
// `EventTagMap` (the per-event tag vocabulary) locally: the tag SHAPES are a
// client concern, only the NAMES are shared. Because `TagsFor<E>` indexes
// EventTagMap by this union, adding a name here without adding the matching
// EventTagMap key is a compile error — the totality guard is free.
//
// `as const` is load-bearing: without it the array widens to `string[]` and
// `(typeof WEB_TELEMETRY_EVENT_NAMES)[number]` becomes `string`, which then
// cannot index EventTagMap.
// ---------------------------------------------------------------------------

export const WEB_TELEMETRY_EVENT_NAMES = [
  "web.connect.attempt",
  "web.connect.connected",
  "web.connect.unreachable",
  "web.connect.unauthorized",
  "web.connect.version_mismatch",
  /** Connect attempt rejected with an auth-required response (no/expired session). */
  "web.connect.auth_required",
  /** Connect attempt rejected with an access-denied response (authenticated but not authorized). */
  "web.connect.access_denied",
  "web.workspaces.list",
  /** STORY-1: workspace unregister (remove()) outcome. */
  "web.workspaces.remove",
  /** STORY-2: unregister confirmation dialog — confirmed vs. cancelled (Cancel/Escape/outside-click). */
  "web.workspaces.remove_dialog",
  /** STORY-3: a removal cleared the active (currently-open) workspace's selection/nav state. */
  "web.workspaces.remove_active_cleared",
  /** Add-folder dialog outcome — registered a new workspace, user canceled, or an error occurred. */
  "web.workspace.add_folder",
  /** Auto-open on startup — either a workspace was auto-selected or none was found. */
  "web.workspace.auto_open",
  "web.docs.list",
  /** SEARCH Phase B: one command-palette text-mode search request settled. */
  "web.search.query",
  "web.tree.expand",
  "web.doc.view",
  "web.doc.save",
  "web.history.view",
  "web.history.page",
  "web.rollback.attempt",
  "web.rollback.success",
  "web.marker.add",
  /** P1-2: Suggest composer add (type:"suggestion"). */
  "web.marker.addSuggestion",
  "web.marker.reply",
  "web.marker.resolve",
  "web.marker.assign",
  /** P1-4/P1-5: suggestion Accept — PATCH action:"accept". */
  "web.marker.accept",
  /** P1-4/P1-5: suggestion Reject — PATCH action:"reject". */
  "web.marker.reject",
  "web.comments.toggle",
  /** LAYOUT-005: comments view-mode (list vs in-place) selection. */
  "web.comments.viewmode",
  "web.editor.toggle",
  "web.editor.format",
  "web.editor.fidelity",
  /** WEB-010: format action could not resolve a target block (no selection / anchor miss). */
  "web.editor.format_miss",
  /** WEB-010: flush could not commit a block edit (caret/block/element resolution failed). */
  "web.editor.flush_miss",
  /** WEB-021: a flush hit the lossy-conversion guard — the block's existing byte-faithful source was kept unchanged. */
  "web.editor.lossy_failsafe",
  /** WEB-021: a flush hit the marker-divergence guard — re-serializing would have silently dropped an @draftmesh marker or affordance island, so the block was kept unchanged. */
  "web.editor.divergence_guard",
  /** WEB-011: comment-authoring initiation source. */
  "web.comment.start",
  /** P1-2: Suggest-authoring initiation source (mirrors web.comment.start). */
  "web.suggest.start",
  /** WEB-011: block-hover anchor lookup failed — block text not found verbatim in source. */
  "web.comment.anchor_miss",
  /** WEB-011: marker↔chip two-way navigation gesture. */
  "web.comment.nav",
  /** WEB-012: Form reply dialog opened. */
  "web.handoff.open",
  /** WEB-012: scope chosen in the Form reply dialog. */
  "web.handoff.scope",
  /** WEB-012: copy result from the Form reply dialog. */
  "web.handoff.copy",
  /** Migration 0024: Send-to-agent dispatch from the Form reply dialog. */
  "web.handoff.send",
  /** WEB-009: collapsible shell region (navigator or annotations) toggled. */
  "web.shell.region.toggle",
  /** W5: sign-in flow lifecycle (attempt / success / error). */
  "web.session.signin",
  /** W5: sign-out flow lifecycle (attempt / success / error). */
  "web.session.signout",
  /** W5: manual or automatic sync-now result. */
  "web.sync.now",
  /** W5: session-state pill read from GET state or updated via live event. */
  "web.session.state",
  /** W5: conflict-list screen rendered (bucketed count or error state). */
  "web.conflict.list",
  /** W5: conflict resolution attempt and its outcome. */
  "web.conflict.resolve",
  /** W5: daemon-wide WebSocket lifecycle (not workspace-scoped). */
  "web.events.socket",
  /** STORY-007: an island's "Edit in code view" button was activated from the live PM edit surface. */
  "web.edit.island_deep_link",
  /** PM->markdown serialize failed (a PmSerializeError, or an unexpected throw) — the failure banner is shown and the buffer is never adopted. */
  "web.edit.serialize_error",
  /** Phase 2b: a suggest-capture input gesture was blocked — either the
   *  fail-closed `filterTransaction` backstop rejected a transaction it
   *  couldn't prove was capture-safe, or a view-level gesture (Enter,
   *  cross-block Backspace/Delete, drop) is out of scope for capture mode. */
  "web.suggest.capture_blocked",
  /** Phase 2b: a capture-mode serialization (stripPendingSuggestions applied
   *  before serializeDocument — see pm-suggest-strip.ts / pm-editor.tsx) came
   *  out different from the current source. Means the fail-closed backstop
   *  leaked a real doc change into what should have been a byte-identical
   *  strip — always a bug, never accepted drift. `site` is which PmEditor
   *  serialization path observed it. */
  "web.suggest.pending_leak",
  /** Phase 2b: `pm-suggest-payload.ts`'s fine-grained anchor search failed (the
   *  deleted text crossed a markdown-syntax boundary, e.g. a `**bold**`
   *  closing delimiter) and the whole-block replace fallback was used
   *  instead. `op` is which op class fell back — insert never falls back
   *  (its anchor is always a verbatim source slice by construction). NO
   *  document content, NO anchor text, NO ws (pure-function callers don't
   *  carry a workspace id). */
  "web.suggest.block_fallback",
  /** #1172 Unit 5: a type-over inside an editable table cell was anchored by
   *  the table-safe rule (`pm-suggest-payload.ts`): `rule` is which quote
   *  won — the typed-over text, the whole cell, or the row line — or
   *  "refused" when no quote occurs once in the table (the flush is refused
   *  and the pending marks stay). NO document content, NO anchor text, NO
   *  ws. */
  "web.suggest.table_anchor",
  /** #1172 Unit 6: a Suggest-mode row insert or delete opened the row composer or was refused. NO document content. */
  "web.suggest.table_row",
  /** Phase 2b: fires when a whole-doc re-projection (pm-editor.tsx's source-
   *  change effect) is about to wipe pending suggest-capture marks that no
   *  snapshot pass ever captured — the flush controller's
   *  `hasUnsnapshotPending` guard. Must be UNREACHABLE when the flush
   *  controller is properly wired (its pre-adopt full flush always snapshots
   *  everything before the wipe); this event exists purely to make a future
   *  regression in that wiring loud instead of a silent data loss. `site` is
   *  which re-projection path fired the guard. NO document content, NO ws
   *  (component-level event, no workspace id threaded through PmEditor's
   *  telemetry prop). */
  "web.suggest.pending_dropped",
  /** Phase 2b typeover-drain fix: a suggest-flush drain's submit REJECTED
   *  (the POST itself failed) — the failed descriptor was dropped and the
   *  rest of the queue retained. `retainedCount` is how many descriptors
   *  remain queued after the drop, so a redundant retry storm (many failures
   *  in a row, each retaining more of the same growing tail) is visible in
   *  aggregate. NO document content, NO ws. */
  "web.suggest.flush_drain_failed",
  /** Phase 2b typeover-drain fix: a suggest-flush submit's bounded wait for
   *  its own adoption to land expired — the POST still succeeded
   *  server-side (the marker exists), but the drain stops and retains the
   *  rest of its queue until a later adoption/flush resumes it (see
   *  `SuggestSubmitOutcome`'s doc comment in pm-suggest-flush.ts). No tags:
   *  purely a counter of how often this bounded wait actually expires. */
  "web.suggest.flush_adopt_timeout",
  /** Phase 2b typeover-drain fix: the doc-switch/unmount detached-completion
   *  path (suggest-detached-complete.ts) failed to complete one retained
   *  descriptor against its OLD document. `stage` is which step failed —
   *  "read" (the refresh GET), "post" (the suggestion POST itself, a
   *  non-2xx or malformed response), or "network" (a transport throw at
   *  either step). NO document content, NO ws (fire-and-forget, no retry —
   *  see that module's own doc comment). */
  "web.suggest.flush_detached_failed",
  /** Deep-link copy result — "Copy link to section" from the rendered-surface
   *  selection popup, "Copy link to folder" from a Files-tree row, or "Copy
   *  link to comment" from an annotation chip (mirrors web.handoff.copy's
   *  outcome convention). NO URL/content in tags, and NO marker id. */
  "web.deeplink.copy",
  /** OBS-002: a request through the app's one `DaemonRequest` seam failed in
   *  transport — it aborted, it never reached a server, or it came back 5xx.
   *  Emitted by `withTransportBeacons`, which wraps the capability at mint
   *  time, so every store is covered without a per-store failure hook. Tags
   *  carry the SCRUBBED route template (never a document path or query
   *  string), the failure kind, elapsed ms, and the daemon's `x-request-id`
   *  when a response carried one — which is what joins a client-observed
   *  failure to the daemon's own request record. */
  "web.transport.failure",
] as const;

/** One of the closed set above. */
export type WebTelemetryEventName = (typeof WEB_TELEMETRY_EVENT_NAMES)[number];

const NAME_SET: ReadonlySet<string> = new Set<string>(WEB_TELEMETRY_EVENT_NAMES);

/** Trust-boundary check: is this caller-supplied string one of the known names? */
export function isWebTelemetryEventName(value: string): value is WebTelemetryEventName {
  return NAME_SET.has(value);
}

// ---------------------------------------------------------------------------
// POST /v1/diagnostics/events — the beacon batch endpoint (OBS-002).
// ---------------------------------------------------------------------------

/**
 * The beacon endpoint's path. Shared so the daemon matches, the exporter
 * posts, and `withTransportBeacons` SKIPS the same string — a beacon about a
 * failed beacon delivery would refill the queue with its own noise and evict
 * the outage records the queue exists to preserve.
 */
export const DIAGNOSTICS_EVENTS_PATH = "/v1/diagnostics/events";

/** Events per POST. A larger batch is terminal (413), not truncated — the client splits. */
export const DIAGNOSTICS_MAX_BATCH_EVENTS = 50;

/** Request body cap, enforced as bytes on the wire before the body is parsed. */
export const DIAGNOSTICS_MAX_BODY_BYTES = 32 * 1024;

/**
 * Ceiling on the batch envelope's client-asserted `dropped` count.
 *
 * CLAMPED rather than rejected: an inflated count is not a malformed batch, and
 * refusing it would throw away the events that ARE in it. But the value feeds a
 * process-lifetime counter (`obs.beacon_dropped`, surfaced in the health
 * snapshot), so one POST asserting 1e15 would pin that number until restart.
 * Two orders of magnitude above the exporter's own queue bound, so a truthful
 * client is never clipped.
 */
export const DIAGNOSTICS_MAX_DROPPED_PER_BATCH = 10_000;

/** Tag keys per event. Tags are a flat map — no nesting, no arrays. */
export const DIAGNOSTICS_MAX_TAG_KEYS = 12;

/** Tag string-value length. Longer values are rejected, not truncated. */
export const DIAGNOSTICS_MAX_TAG_VALUE_CHARS = 200;

/**
 * Issue #1080: the closed ALPHABET a string tag value is drawn from. Every tag
 * the web app emits is an identifier — an opaque id, a scrubbed route
 * template, an error code, a discriminant — so no legitimate value carries
 * whitespace, quotes, angle brackets or control characters. A value outside it
 * is rejected (the whole batch, like every other malformation): an operator or
 * the `monitor` skill reading the ring must never be reading a sentence an
 * arbitrary signed-in account chose to put there.
 */
export const DIAGNOSTICS_TAG_VALUE_PATTERN = /^[A-Za-z0-9._~:/{}*@+%-]*$/;

/** Issue #1080: a tag KEY is a short identifier, never free text. */
export const DIAGNOSTICS_TAG_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/**
 * Issue #1080: the one shape an event's `at` may take — the UTC
 * `Date.prototype.toISOString()` form the web exporter sends. `Date.parse`
 * alone is not a gate: V8 skips parenthesized text, so
 * `"Mon Oct 19 2026 (any sentence) 10:00"` parses and would land verbatim.
 */
export const DIAGNOSTICS_EVENT_AT_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

/** A tag value. Flat scalars only, so a record can never carry a nested object. */
export type WebTelemetryTagValue = string | number | boolean;

/** One beacon in a batch. `at` is the CLIENT-asserted emit time (the sink stamps its own `ts`). */
export interface WebTelemetryEventWire {
  name: WebTelemetryEventName;
  /** ISO-8601 instant, asserted by the client — never trusted as authoritative. */
  at: string;
  tags?: Record<string, WebTelemetryTagValue>;
}

/**
 * The batch envelope. `dropped` is the exporter's own count of events its
 * bounded queue evicted since the last DELIVERED batch — declared here rather
 * than left as an extra key so the strict `additionalProperties` parse doesn't
 * reject the client's own honest overflow report.
 */
export interface WebTelemetryBatchWire {
  events: WebTelemetryEventWire[];
  dropped?: number;
}
