// Minimal web telemetry.
//
// Tags carry connection/list metadata only — never the token, never document
// content, never a file path or workspace path (privacy + cardinality; the
// opaque `ws` id is the only workspace identifier allowed). A real exporter
// can replace `noopTelemetry` later; the interface is the contract.

import { WEB_TELEMETRY_EVENT_NAMES } from "@draftmesh/contracts";

import type { SaveTrigger } from "../workspaces/doc-save-store";
import type { HistoryLoadTrigger } from "../workspaces/doc-history-store";

/**
 * The event-name union. The NAMES now live in @draftmesh/contracts because the
 * daemon validates incoming beacons against them (OBS-002) — deriving the type
 * from that array is what keeps web and wire from drifting. The per-event tag
 * vocabulary below stays here: only the names are shared.
 *
 * The indexed access in `TagsFor` makes `EventTagMap` total over this union by
 * construction — add a name to the contracts array without a matching key here
 * and the compiler says so.
 */
export type WebTelemetryEvent = (typeof WEB_TELEMETRY_EVENT_NAMES)[number];

/** Back-compat alias from before the union widened beyond connect events. */
export type ConnectTelemetryEvent = WebTelemetryEvent;

/**
 * Exact tag vocabulary per event. Call sites pass an object literal so
 * TypeScript's excess-property check enforces the closed set: `{ token: "…" }`
 * or `{ path: "…" }` does not compile against any of these shapes.
 */
type EventTagMap = {
  "web.connect.attempt": Record<never, never>;
  "web.connect.connected": { latencyMs: number };
  "web.connect.unreachable": { reason: string };
  "web.connect.unauthorized": { latencyMs: number };
  "web.connect.version_mismatch": { daemonApiVersion: string };
  "web.connect.auth_required": { httpStatus: number };
  "web.connect.access_denied": { httpStatus: number };
  "web.workspaces.list": { count: number; latencyMs: number };
  /**
   * STORY-1: workspace unregister (remove()) outcome. `result` is the terminal
   * disposition: ok (removed), already_gone (404 not_found — treated as
   * success), unreachable (transport failure or malformed body), or envelope
   * (a non-not_found error envelope). NO workspace path or ws value in tags
   * (privacy + cardinality — matches web.workspaces.list).
   */
  "web.workspaces.remove": {
    result: "ok" | "already_gone" | "unreachable" | "envelope";
  };
  /**
   * STORY-2: unregister confirmation dialog outcome. `outcome` is "confirmed"
   * when the user clicks the dialog's destructive confirm button (regardless
   * of the subsequent request's own result — that is web.workspaces.remove's
   * job), or "cancelled" when the dialog is dismissed via Cancel, Escape, or
   * an outside click without ever confirming. NO ws or workspace path in tags
   * (privacy + cardinality — matches web.workspaces.remove).
   */
  "web.workspaces.remove_dialog": {
    outcome: "confirmed" | "cancelled";
  };
  /**
   * STORY-3: emitted when a successful removal cleared the shell's active
   * (currently-selected/open) workspace — informational only, so it's
   * possible to tell from telemetry alone how often users remove the
   * workspace they're currently looking at. No tags: NO ws, NO path
   * (privacy + cardinality).
   */
  "web.workspaces.remove_active_cleared": Record<never, never>;
  /**
   * Add-folder dialog outcome. `outcome` is the terminal disposition: registered
   * (a new workspace was successfully added), canceled (user dismissed the dialog
   * without saving), or error (the registration call failed). Tags carry only the
   * outcome discriminant — NO workspace path, NO token, NO folder name
   * (privacy + cardinality).
   */
  "web.workspace.add_folder": {
    outcome: "registered" | "canceled" | "error";
  };
  /**
   * Auto-open on startup. `outcome` is:
   *   - selected  — a workspace/document was found and opened automatically
   *   - not_found — nothing was available (or a deep-link target was DENIED),
   *                 and the picker or the no-access notice was shown instead
   *   - error     — the open failed for a reason that is NOT a denial: a
   *                 transport failure or a 5xx. Distinct from not_found on
   *                 purpose — folding it in made a hiccuping server look like
   *                 a permissions outcome, and (before this) the deep-link
   *                 fallback reported those failures as `selected`, so the
   *                 metric claimed a success the user never saw.
   *   - sole      — issue #447: no boot link, and the list held exactly one
   *                 openable workspace, so the desktop shell opened it.
   *                 Distinct from `selected` so the metric still separates
   *                 "followed a link" from "had only one place to go".
   * Tags carry only the outcome discriminant — NO workspace path, NO folder
   * name (privacy + cardinality).
   */
  "web.workspace.auto_open": {
    outcome: "selected" | "not_found" | "error" | "sole";
  };
  "web.docs.list": { ws: string; page: number; latencyMs: number; docCountBucket: string };
  /**
   * SEARCH Phase B command-palette text search (search-store.ts). Emitted once
   * per settled request, success or failure.
   *
   * NEVER the query text: a search term is document prose the user typed, and
   * the daemon deliberately keeps it out of the URL for the same reason. NEVER
   * a document path either — `hitCountBucket` (via bucketDocCount) is the only
   * thing said about the results. Name-mode ranking is purely client-side and
   * emits nothing at all.
   */
  "web.search.query": {
    ws: string;                       // opaque HOST-002 id only
    // "semantic" is the Phase C lane; "name" never appears because name
    // ranking is client-side and issues no request to time.
    mode: "text" | "semantic";
    outcome: "loaded" | "failed";
    latencyMs: number;
    hitCountBucket?: string;          // omitted on failure
  };
  /**
   * Tree expansion events. Tags carry the opaque ws id only — NEVER paths,
   * folder names, or workspace path (privacy + cardinality).
   * Per-page counts and latency are already covered by web.docs.list (emitted
   * from docs-store per page), so this event only tracks expansion GESTURES.
   * A "page" discriminant was drafted but never emitted; it has been removed
   * to keep the declared contract truthful.
   *
   * Two gestures are declared (issue #312): "expand" is the first workspace
   * expansion, "reveal" is a doc-bar breadcrumb press that expands the Files
   * tree down to one of the open document's ancestor folders. The
   * discriminant is WIDENED here rather than a new beacon name being minted —
   * the daemon validates beacon names and only structurally validates tags,
   * so widening a tag union is the cheap, already-trodden path
   * (web.deeplink.copy gained its `target` field the same way). The folder
   * path the reveal targets is NEVER a tag value.
   */
  "web.tree.expand": {
    ws: string;                    // opaque HOST-002 id only
    event: "expand" | "reveal";    // workspace expansion / breadcrumb reveal
  };
  "web.doc.view": {
    ws: string;
    event: "open" | "render-success" | "degraded-marker-shown" | "orphaned-marker-shown" | "error-state-shown";
    errorCode?: string;
    degradedCount?: number;
    orphanedCount?: number;
  };
  "web.doc.save": {
    ws: string;
    event: "attempt" | "success" | "stale" | "error";
    latencyMs?: number;
    errorCode?: string;
    editsPreserved?: boolean;
    /** WEB-018/019: what initiated this save — manual (Cmd-S), an idle
     *  auto-save, or a lifecycle-edge force-save (blur / surface_switch /
     *  navigate / beforeunload). Never affects the wire body, telemetry only. */
    trigger?: SaveTrigger;
  };
  /**
   * A history load. `trigger` (issue #206) separates the two ways one starts:
   * "manual" is a reader expanding the Version history panel — the WEB-005
   * panel-usage signal, and the ONLY variant that may carry
   * `event: "error-state-shown"`, since only then is a failure rendered to
   * anyone. "auto" is the sign-off badge's background paging with the panel
   * closed; a failed auto load reports its `errorCode` WITHOUT claiming an
   * error state was shown. Filter on `trigger === "manual"` to keep reading
   * these as panel opens.
   */
  "web.history.view": {
    ws: string;
    trigger: HistoryLoadTrigger;
    event?: "error-state-shown";
    count?: string;
    errorCode?: string;
  };
  "web.history.page": { ws: string; page: number; trigger: HistoryLoadTrigger };
  "web.rollback.attempt": { ws: string; errorCode?: string };
  "web.rollback.success": { ws: string; outcome: "restored" | "noop" };
  /**
   * Marker authoring events. Tags carry counts/codes only — never comment
   * content, quotes, anchor text, or document paths (privacy + cardinality).
   */
  "web.marker.add": {
    ws: string;
    event: "attempt" | "success" | "stale" | "error";
    latencyMs?: number;
    errorCode?: string;
    editsPreserved?: boolean;
    textPreservedOnConflict?: number;
    /** Low-cardinality span classification: single-paragraph vs multi-paragraph quote. */
    spanKind?: "single" | "multi";
    /** 1 when the daemon placed the marker at a fallback offset because the
     *  quoted text was not found in the on-disk content. Observable signal for
     *  the orphaned-on-add condition the UI surfaces to the user. */
    orphanedOnAdd?: 1;
    /**
     * Optional low-cardinality span classification, mixed when the add quote
     * crosses a prose-to-table boundary (contains both prose and table syntax).
     * Telemetry-only; NOT a wire field; never sent to the daemon.
     */
    surface?: "mixed";
  };
  /**
   * P1-2: Suggest composer add (type:"suggestion"). Same shape as
   * web.marker.add — quote-anchored, so the same span/surface classification
   * applies.
   */
  "web.marker.addSuggestion": {
    ws: string;
    event: "attempt" | "success" | "stale" | "error";
    latencyMs?: number;
    errorCode?: string;
    editsPreserved?: boolean;
    textPreservedOnConflict?: number;
    /** Low-cardinality span classification: single-paragraph vs multi-paragraph quote. */
    spanKind?: "single" | "multi";
    /** 1 when the daemon placed the marker at a fallback offset because the
     *  quoted text was not found in the on-disk content. */
    orphanedOnAdd?: 1;
    /**
     * Optional low-cardinality span classification, mixed when the quote
     * crosses a prose-to-table boundary (contains both prose and table syntax).
     * Telemetry-only; NOT a wire field; never sent to the daemon.
     */
    surface?: "mixed";
    /** Phase 2b: distinguishes a type-over capture flush from a popup composer
     *  submission. Absent for popup submissions. Telemetry-only; NOT a wire
     *  field; never sent to the daemon. */
    source?: "typeover";
  };
  "web.marker.reply": {
    ws: string;
    event: "attempt" | "success" | "stale" | "error";
    latencyMs?: number;
    errorCode?: string;
    editsPreserved?: boolean;
    textPreservedOnConflict?: number;
    /** 1 when the daemon placed a replied-to marker at a fallback offset (orphaned
     *  after the reply PATCH) because the quoted text could not be found. */
    orphanedOnPatch?: 1;
  };
  "web.marker.resolve": {
    ws: string;
    event: "attempt" | "success" | "stale" | "error";
    latencyMs?: number;
    errorCode?: string;
    editsPreserved?: boolean;
    textPreservedOnConflict?: number;
    /** 1 when the daemon placed a resolved marker at a fallback offset (orphaned
     *  after the resolve PATCH) because the quoted text could not be found. */
    orphanedOnPatch?: 1;
  };
  "web.marker.assign": {
    ws: string;
    event: "attempt" | "success" | "stale" | "error";
    latencyMs?: number;
    errorCode?: string;
    editsPreserved?: boolean;
    textPreservedOnConflict?: number;
    /** 1 when the daemon placed an assigned marker at a fallback offset (orphaned
     *  after the assign PATCH) because the quoted text could not be found. */
    orphanedOnPatch?: 1;
  };
  /**
   * P1-4/P1-5: Accept a suggestion marker. The decision response never
   * echoes a marker (the marker is removed in the same commit as the byte
   * edit), so there is no `orphanedOnPatch` signal here — an orphaned
   * accept attempt is rejected outright (409 `suggestion_orphaned`,
   * surfaced via `errorCode`), it never succeeds with a fallback offset.
   */
  "web.marker.accept": {
    ws: string;
    event: "attempt" | "success" | "stale" | "error";
    latencyMs?: number;
    errorCode?: string;
    editsPreserved?: boolean;
    textPreservedOnConflict?: number;
  };
  /** P1-4/P1-5: Reject a suggestion marker. Same shape as `web.marker.accept`
   *  — reject has no orphaned-block case, so no additional tags. */
  "web.marker.reject": {
    ws: string;
    event: "attempt" | "success" | "stale" | "error";
    latencyMs?: number;
    errorCode?: string;
    editsPreserved?: boolean;
    textPreservedOnConflict?: number;
  };
  /**
   * WEB-008 comments-panel disclosure toggle. open=true on expand, false on
   * collapse. Count is bucketed via bucketDocCount — never comment text, never
   * a document path, never marker ids (privacy + cardinality). `ws` is the
   * opaque workspace id, consistent with the other doc-scoped events.
   */
  "web.comments.toggle": {
    ws: string;
    open: boolean;
    commentCountBucket: string;
  };
  /**
   * LAYOUT-005 comments view-mode change. Emitted when the view-mode changes
   * between list and in-place rendering. `mode` is the mode rendered after the
   * change; `trigger` is "manual" when the user explicitly toggled the mode, or
   * "fallback" when the app auto-degraded to list mode (e.g. in Code view or a
   * narrow pane). `commentCountBucket` is optional — when provided it is bucketed
   * via bucketDocCount. NO comment text, document paths, or marker ids in tags
   * (privacy + cardinality). `ws` is the opaque workspace id.
   */
  "web.comments.viewmode": {
    ws: string;
    mode: "list" | "inplace";
    trigger: "manual" | "fallback";
    commentCountBucket?: string;
  };
  /**
   * WEB-010 rich/code authoring surface toggle. `surface` is which view the
   * user switched TO. Carries the opaque ws id only — never document content,
   * marker/quote text, or paths (privacy + cardinality).
   */
  "web.editor.toggle": {
    ws: string;
    surface: "rich" | "code";
  };
  /**
   * WEB-010 formatting-bar action. `format` is the canonical construct applied
   * (an opaque enum, never the formatted content). No document content in tags.
   */
  "web.editor.format": {
    ws: string;
    format:
      | "bold"
      | "italic"
      | "code"
      | "h1"
      | "h2"
      | "h3"
      | "paragraph"
      | "bullet"
      | "numbered"
      | "quote";
  };
  /**
   * WEB-010 byte-fidelity guard counter. `preserved` is true when the save kept
   * untouched-block bytes verbatim (minimal-diff round-trip); false when a full
   * re-serialize was needed (e.g. a Code-view rewrite). NO content in tags.
   */
  "web.editor.fidelity": {
    ws: string;
    preserved: boolean;
  };
  /**
   * WEB-010 format-action anchor miss. Emitted when applyFormat cannot resolve a
   * target block (no usable selection, null caretOffset, or missing block).
   * `reason` is a discriminant for diagnosing which resolution step failed.
   * NO document content, selection text, or file paths in tags.
   */
  "web.editor.format_miss": {
    ws: string;
    format: string;
    reason: "no_selection" | "block_undefined" | "range_clamped";
  };
  /**
   * WEB-010 flush-action resolution miss. Emitted when flushPendingEdit cannot
   * commit a block edit because caret, block, or element resolution failed.
   * `reason` is a discriminant for diagnosing which step failed.
   * NO document content, selection text, or file paths in tags.
   */
  "web.editor.flush_miss": {
    ws: string;
    reason: "no_caret" | "no_block" | "no_element";
  };
  /**
   * WEB-021 lossy-conversion guard counter. Emitted whenever a flush detects a
   * construct the rich serializer cannot represent (image, strikethrough, task
   * checkbox, nested list, unknown element) and keeps the block's existing
   * byte-faithful source unchanged rather than committing a degraded result.
   * NO document content in tags.
   */
  "web.editor.lossy_failsafe": {
    ws: string;
  };
  /**
   * WEB-021 marker-divergence guard counter. Emitted whenever a flush detects
   * that re-serializing the block would silently drop content unrecoverable
   * from the DOM (a dropped affordance/marker island, or an `@draftmesh`
   * marker present in the block's raw source but absent from the
   * re-serialized markdown) and keeps the block unchanged rather than
   * committing the divergent result. NO document content in tags.
   */
  "web.editor.divergence_guard": {
    ws: string;
  };
  /**
   * WEB-011 comment-authoring initiation source. `source` distinguishes the
   * affordance that opened the composer. NO selected text, NO quote, NO paths.
   */
  "web.comment.start": {
    ws: string;
    source: "selection" | "block-hover";
  };
  /**
   * P1-2: Suggest-authoring initiation source. Mirrors web.comment.start's
   * shape; the Suggest gesture is selection-only in P1 (no block-hover
   * affordance), but `source` is kept for parity/future extension.
   * NO selected text, NO quote, NO paths.
   */
  "web.suggest.start": {
    ws: string;
    source: "selection";
  };
  /**
   * WEB-011 block-hover anchor miss. Emitted when the hovered block's text
   * cannot be found verbatim in the document source (e.g. rendered
   * transformations changed the text). The composer is NOT opened; this event
   * is distinct from web.comment.start so the start→submit funnel remains clean.
   * NO block text, NO quote, NO paths in tags (privacy + cardinality).
   */
  "web.comment.anchor_miss": {
    ws: string;
  };
  /**
   * WEB-011 marker↔chip navigation gesture. `direction` is which way the user
   * navigated: marker→chip or chip→marker. NO content, NO marker ids.
   */
  "web.comment.nav": {
    ws: string;
    direction: "marker-to-chip" | "chip-to-marker";
  };
  /**
   * WEB-012 Form reply dialog opened. `ws` is the opaque workspace id.
   * NO comment text, quotes, document content, or prompt body in tags.
   */
  "web.handoff.open": {
    ws: string;
  };
  /**
   * WEB-012 scope chosen in the Form reply dialog. `scope` is the chosen
   * filter ("mine" or "all_open"). `commentCountBucket` is bucketed.
   * NO comment text, quotes, or content in tags.
   */
  "web.handoff.scope": {
    ws: string;
    scope: "mine" | "all_open";
    commentCountBucket: string;
  };
  /**
   * WEB-012 copy result. `outcome` is "success" when the clipboard write
   * succeeded; "fallback" when the API was unavailable/denied and the
   * textarea was selected for manual copy instead. NO content in tags.
   */
  "web.handoff.copy": {
    ws: string;
    outcome: "success" | "fallback";
  };
  /**
   * Send-to-agent dispatch from the Form reply dialog (migration 0025).
   * `outcome` is the request result; `protocol` is the target agent's wire.
   * NO content, NO agent ids in tags.
   */
  "web.handoff.send": {
    ws: string;
    outcome: "success" | "failure";
    protocol: string;
  };
  /**
   * Deep-link copy result. `target` is which link shape was produced:
   * "section" from the rendered-surface selection popup ("Copy link to
   * section"), "folder" from a Files-tree folder row ("Copy link to folder"),
   * "comment" from an annotation chip's "Copy link to comment".
   * `outcome` mirrors web.handoff.copy: "success" when the clipboard write
   * succeeded; "fallback" when the API was unavailable/denied and the URL was
   * surfaced for manual copy instead. NO URL/content in tags — and, for the
   * folder case specifically, NO folder name or path (matches the region-
   * toggle event's rule).
   */
  "web.deeplink.copy": {
    ws: string;
    outcome: "success" | "fallback";
    /** "comment" is the AnnotationChip's "Copy link to comment" affordance;
     *  "heading" is the heading-hover 🔗 button (issue #47) — same minted URL
     *  shape as "section", distinguished so the two gestures stay separable.
     *  The marker id is NEVER a tag — see the no-marker-ids rule above. */
    target: "section" | "folder" | "comment" | "heading";
  };
  /**
   * WEB-009 collapsible shell region disclosure toggle. `region` names which
   * side region changed; `state` is what it transitioned TO; `trigger` is
   * whether the user activated the tab/control ("manual") or it happened
   * programmatically ("auto" — e.g. Navigator auto-collapses on document open).
   * `commentCountBucket` is set ONLY for the annotations region (bucketed via
   * bucketDocCount). NO document content, NO file/workspace paths, NO folder
   * names, NO marker ids, NO comment text in tags (privacy + cardinality).
   */
  "web.shell.region.toggle": {
    region: "navigator" | "annotations" | "files" | "history" | "agents";
    state: "expanded" | "collapsed";
    trigger: "manual" | "auto";
    commentCountBucket?: string;
  };
  /**
   * W5 sign-in flow lifecycle. `event` is the phase: attempt before the
   * request is issued, success on confirmation, error on failure.
   * `errorCode` is an opaque error discriminant (e.g. HTTP status or an
   * auth-provider code). NO credentials, tokens, usernames, or paths in tags
   * (privacy + cardinality). `ws` is the opaque workspace id.
   */
  "web.session.signin": {
    ws: string;
    event: "attempt" | "success" | "error";
    errorCode?: string;
  };
  /**
   * W5 sign-out flow lifecycle. `event` is the phase: attempt before the
   * request is issued, success on confirmation, error on failure.
   * `errorCode` is an opaque error discriminant. NO credentials, tokens,
   * usernames, or paths in tags (privacy + cardinality). `ws` is the opaque
   * workspace id.
   */
  "web.session.signout": {
    ws: string;
    event: "attempt" | "success" | "error";
    errorCode?: string;
  };
  /**
   * W5 manual or automatic sync-now result. `outcome` is the terminal
   * disposition of the sync operation: inert (nothing to sync), up_to_date
   * (remote already matches local), synced (changes pushed/pulled), auth_required
   * (user must re-authenticate), deferred (retried later), conflict (merge
   * conflict detected), or error. `errorCode` is an opaque error discriminant.
   * NO file paths, workspace paths, versionIds, conflict ids, or region text
   * in tags (privacy + cardinality). `ws` is the opaque workspace id.
   */
  "web.sync.now": {
    ws: string;
    outcome:
      | "inert"
      | "up_to_date"
      | "synced"
      | "auth_required"
      | "deferred"
      | "conflict"
      | "error";
    errorCode?: string;
  };
  /**
   * W5 session-state pill read from GET state or updated via a live push event.
   * `event` distinguishes a polling read ("read") from a live-event update
   * ("changed"), and "confirm-failed" when the server failed to confirm a
   * seeded state (transport throw, non-2xx, or unparseable body). In the
   * "confirm-failed" case `errorCode` carries the envelope code when one is
   * present, or the string "unreachable" / "parse_error" when not. NO session
   * tokens, principal ids, or paths in tags (privacy + cardinality). `ws` is
   * the opaque workspace id.
   */
  "web.session.state": {
    ws: string;
    event: "read" | "changed" | "confirm-failed";
    errorCode?: string;
  };
  /**
   * W5 conflict-list screen rendered. `count` is a bucketed conflict count
   * (via bucketDocCount) when the list is shown successfully; omit it and set
   * `event:"error-state-shown"` when the screen shows an error. `errorCode` is
   * an opaque discriminant for the error case. NO conflict ids, document paths,
   * or region text in tags (privacy + cardinality). `ws` is the opaque workspace id.
   */
  "web.conflict.list": {
    ws: string;
    count?: string;
    event?: "error-state-shown";
    errorCode?: string;
  };
  /**
   * W5 conflict resolution attempt and its outcome. `event` is the phase:
   * attempt before the request is issued, success on commit, stale when the
   * server reports a version conflict, invalid when the payload is rejected,
   * or error on unexpected failure. `errorCode` is an opaque discriminant.
   * NO conflict ids, versionIds, document paths, or region text in tags
   * (privacy + cardinality). `ws` is the opaque workspace id.
   */
  "web.conflict.resolve": {
    ws: string;
    event: "attempt" | "success" | "stale" | "invalid" | "error";
    errorCode?: string;
  };
  /**
   * W5 daemon-wide WebSocket lifecycle. `event` is the transition:
   * open (connection established), closed (connection lost), reconnect
   * (reconnection attempt started), frame-ignored (unrecognised frame
   * type discarded), or reconnect-reconcile (state reconciled after
   * reconnection). This event is NOT workspace-scoped; `ws` is intentionally
   * absent because the daemon WebSocket is not tied to a single workspace
   * (privacy + cardinality).
   */
  "web.events.socket": {
    event:
      | "open"
      | "closed"
      | "reconnect"
      | "frame-ignored"
      | "reconnect-reconcile";
  };
  /**
   * STORY-007: an opaqueBlock island's "Edit in code view" button was
   * activated inside the live PM edit surface, dropping into code view at
   * that island's location. `kind` is the island's opaque block kind (Table,
   * FencedCode, Frontmatter, etc.) — NO raw island bytes, NO document path.
   * `ws` is the opaque workspace id.
   */
  "web.edit.island_deep_link": {
    ws: string;
    kind: string;
  };
  /**
   * PM->markdown serialize failed — `serializeDocument`/`serializeBlockNode`
   * threw instead of returning a string, from PmEditor's caller-initiated
   * `serialize()` (a save, a switchMode, a compare; #1461 U5.4: never per
   * keystroke).
   * `kind`/`typeName` come from the thrown `PmSerializeError` when the error
   * is one (node/mark type name — an opaque schema-internal identifier, NOT
   * document content); both fall back to "unknown" for any other thrown
   * value. NO document content, NO raw error message in tags (privacy +
   * cardinality). `ws` is the opaque workspace id.
   */
  "web.edit.serialize_error": {
    ws: string;
    kind: "node" | "mark" | "unknown";
    typeName: string;
  };
  /**
   * Phase 2b suggest-capture block. `reason` is a discriminant for which
   * guard fired: block-structure (split/join/wrap/insert-block/setBlockType/
   * Enter), format-mark (a non-suggest AddMark/RemoveMark step), unmarked-
   * removal (deleting unmarked or suggestDel-marked text/atoms outside the
   * capture builders), attr-change (a node/doc attribute rewrite),
   * drop (a drag-and-drop gesture), block-join (an empty-selection
   * Backspace/Delete that would merge two blocks), or unknown-step (any step
   * type the backstop doesn't specifically recognize — fail closed). NO
   * document content, NO ws (this fires from a headless capture-mode
   * plugin/view prop that doesn't carry a workspace id).
   */
  "web.suggest.capture_blocked": {
    reason:
      | "block-structure"
      | "format-mark"
      | "unmarked-removal"
      | "attr-change"
      | "drop"
      | "block-join"
      | "unknown-step";
  };
  /**
   * Phase 2b suggest-capture leak. Fires when a stripped capture-mode
   * serialization diverges from PmEditor's committed source — see the union
   * member's doc comment. `site` is which PmEditor call path detected the
   * divergence: since #1461 U5.4 always `"getMarkdown"` (the caller-initiated
   * `serialize()` in Suggest, or `leaveSuggest()`); `"onUpdate"`, the old
   * per-keystroke check, is kept in the union for the wire contract and is no
   * longer emitted. NO document content, NO ws (component-level event, no
   * workspace id threaded through PmEditor's telemetry prop).
   */
  "web.suggest.pending_leak": {
    site: "onUpdate" | "getMarkdown";
  };
  /**
   * Phase 2b block-fallback counter. `op` is the suggestion op class that
   * fell back to a whole-block replace (replace or delete only — insert
   * never falls back). NO document content, NO anchor/quote text.
   */
  "web.suggest.block_fallback": {
    op: "replace" | "delete";
  };
  /**
   * #1172 Unit 5: which table-safe quote a type-over inside an editable
   * table cell was anchored by, or "refused" when none occurs once in the
   * table. NO document content, NO anchor/quote text.
   */
  "web.suggest.table_anchor": {
    rule: "selection" | "cell" | "row" | "refused";
  };
  /**
   * #1172 Unit 6: a row insert or delete asked for in Suggest mode — whether
   * it opened the row composer or was refused (a repeated row, a marker in
   * it, the header, a moved table). NO document content, NO anchor text.
   */
  "web.suggest.table_row": {
    kind: "insert" | "delete";
    outcome: "composer" | "refused";
  };
  /**
   * Phase 2b re-projection drop guard. `site` names which re-projection path
   * fired — always "reprojection" today (pm-editor.tsx's source-change
   * effect is the only one). NO document content.
   */
  "web.suggest.pending_dropped": {
    site: "reprojection";
  };
  /**
   * Phase 2b typeover-drain fix counter. `retainedCount` is the number of
   * descriptors still queued (not yet POSTed) after the failed one was
   * dropped — see the union member's doc comment.
   */
  "web.suggest.flush_drain_failed": {
    retainedCount: number;
  };
  /**
   * Phase 2b typeover-drain fix counter — no tags (see the union member's
   * doc comment).
   */
  "web.suggest.flush_adopt_timeout": Record<never, never>;
  /**
   * Phase 2b typeover-drain fix counter. `stage` is which step of the
   * detached-completion path failed — see the union member's doc comment.
   */
  "web.suggest.flush_detached_failed": {
    stage: "read" | "post" | "network";
  };
  /**
   * OBS-002 transport failure, emitted by `withTransportBeacons` around the
   * single `DaemonRequest` capability.
   *
   * `route` is a SCRUBBED route template (contracts' `scrubRouteTemplate` —
   * the same derivation the daemon logs, so a client-observed failure and the
   * daemon's own request record name the route identically). NEVER a document
   * path, NEVER a query string, NEVER the token.
   *
   * `kind` is the failure class: "aborted" (the caller's AbortSignal fired —
   * a store's timeout budget, or a superseded request), "refused" (the fetch
   * rejected for any other reason: connection refused, DNS, TLS, the daemon
   * being down), or "http-5xx" (a response arrived, and it was a server
   * error). A 4xx is NOT a transport failure and emits nothing — it is an
   * answer, and the store that asked already classifies it.
   *
   * `requestId` is the daemon's `x-request-id` echo, present only on the
   * http-5xx path (a rejected fetch has no response to read it from). It is
   * the join key into the daemon's diagnostic log.
   */
  "web.transport.failure": {
    route: string;
    kind: "aborted" | "refused" | "http-5xx";
    elapsedMs: number;
    requestId?: string;
  };
};

export type TagsFor<E extends WebTelemetryEvent> = EventTagMap[E];

/**
 * Bucket a doc count so telemetry carries bounded cardinality, never an exact
 * per-workspace fingerprint.
 */
export function bucketDocCount(n: number): string {
  if (n <= 0) return "0";
  if (n <= 10) return "1-10";
  if (n <= 100) return "11-100";
  if (n <= 1000) return "101-1000";
  return "1000+";
}

/**
 * Broad union used by recording stubs and stored event arrays. Bracket-access
 * on the union narrows at the call site; the union itself permits any key that
 * exists on at least one member.
 */
export type TelemetryTags = Readonly<Record<string, string | number | boolean>>;

export interface Telemetry {
  /**
   * Emit a telemetry event. The generic `E` constrains `tags` to the exact
   * shape for that event, so unknown keys (e.g. `{ token: "…" }`) are caught
   * by the compiler's excess-property check at every call site.
   */
  emit<E extends WebTelemetryEvent>(event: E, tags?: TagsFor<E>): void;
}

export const noopTelemetry: Telemetry = {
  emit(): void {
    // intentionally empty — no exporter wired yet
  },
};

/**
 * Emit that never throws: telemetry must never break the flow that emits it
 * (mirrors workspaces-store.ts's private safeEmit). `telemetry` may be
 * undefined — UI components often receive it as an optional prop.
 */
export function safeEmit<E extends WebTelemetryEvent>(
  telemetry: Telemetry | undefined,
  event: E,
  tags?: TagsFor<E>
): void {
  try {
    telemetry?.emit(event, tags);
  } catch {
    // Deliberately swallowed — a failing telemetry exporter must not affect UI behavior.
  }
}
