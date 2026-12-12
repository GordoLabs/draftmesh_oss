// Marker-write state machine for WEB-006 (comment / reply / resolve).
//
// submit(ws, path, op, baseVersionId):
//   POST .../markers   (kind:"add")   → posting → succeeded | stale | failed
//   PATCH .../markers/{id} (reply/resolve) → posting → succeeded | stale | failed
//
// Binding invariant: composed text is NEVER discarded. The `op` is held on
// every non-idle branch so the caller can always read back the text/markerId
// that was in flight or rejected. On 200 the store reports the returned
// versionId so the caller can advance its held base. On 412 the store
// transitions to `stale` and keeps the op — the caller reloads latest and
// re-maps the anchor target. On any other failure the store transitions to
// `failed` and keeps the op for a retry.
//
// Inflight dedup: a second submit() call while one is in flight returns the
// same promise — concurrent marker writes never race a stale base. The UI
// MUST disable submit affordances while `status === "posting"`.
//
// Generation counter: reset() bumps the generation so a late response from an
// op issued before a doc-switch is dropped silently (no state bleed onto the
// new document). reset() is called by ProtectedShell in onOpenDoc, onSelect,
// and onBackToDocs.
//
// Git vocabulary never user-facing: we say "version" / "moved ahead" /
// "catching up" — never commit/branch/merge/oid/sha.

import { isErrorEnvelope, type Annotation, type MarkerRequirement, type PrincipalRef } from "@draftmesh/contracts";
import type { DaemonRequest } from "../connection/connection-store";
import {
  noopTelemetry,
  type TagsFor,
  type Telemetry,
  type WebTelemetryEvent,
} from "../connection/telemetry";
import type { ListFailure } from "./list-failure";
import { docReadPath, parseAnnotation } from "./doc-read-store";
import type { AnchorHint } from "./selection-anchor";
import { fitsKeepalive } from "./keepalive";

// ---------------------------------------------------------------------------
// Op types
// ---------------------------------------------------------------------------

export type MarkerOp =
  | { kind: "add"; anchor: AnchorHint; text: string; mentions?: PrincipalRef[] }
  | {
      kind: "addSuggestion";
      anchor: AnchorHint;
      payload:
        | { op: "replace"; replacement: string }
        | { op: "delete" }
        | { op: "insert"; replacement: string };
      note?: string;
      mentions?: PrincipalRef[];
      /** Phase 2b: present when the suggestion came from the type-over capture
       *  pipeline rather than the popup composer. Telemetry-only dimension —
       *  never sent to the daemon. */
      origin?: "typeover";
    }
  /** #250 D1: Ask — a `type:"question"` marker. Same anchor pipeline as `add`;
   *  the prompt is the question text, `options` the optional Choices list and
   *  `assignedTo` an optional assignee picked at creation time (D7 — the same
   *  `PrincipalRef` shape the `assign` op PATCHes onto an existing marker). */
  | {
      kind: "addQuestion";
      anchor: AnchorHint;
      prompt: string;
      options?: string[];
      assignedTo?: PrincipalRef;
      mentions?: PrincipalRef[];
      /** Phase 4: who must answer ("human" | "addressee"). Sent only when set;
       *  absent means anyone who can. */
      requires?: MarkerRequirement;
      /** #250 D3: provenance. `"heuristic"` marks a question PROMOTED from a
       *  detected candidate ("Track as question") rather than typed by hand —
       *  the value the format already reserves, serialized inside
       *  `payload.kind` (never at the top level). Absent for an authored Ask. */
      questionKind?: "heuristic";
    }
  /** Issue #451: set (or clear, with an empty `note`) the note on an existing
   *  suggestion — PATCH {baseVersionId, payload:{op, replacement?, text?}}.
   *  The daemon's payload PATCH replaces the whole payload, so `payload`
   *  must repeat the suggestion's own op/replacement. Used by the type-over
   *  status strip, whose suggestion has usually autosaved (and so exists as a
   *  marker) before the author gets to writing a note. */
  | {
      kind: "suggestionNote";
      markerId: string;
      payload:
        | { op: "replace"; replacement: string }
        | { op: "delete" }
        | { op: "insert"; replacement: string };
      note: string;
    }
  | { kind: "reply"; markerId: string; text: string; mentions?: PrincipalRef[] }
  /** #1188: reword the caller's own reply — PATCH {baseVersionId, editReply}.
   *  The host refuses a non-author 403 `forbidden` and an unknown reply 412.
   *  The 200 body echoes `marker`, so it is handled exactly like `reply`. */
  | {
      kind: "editReply";
      markerId: string;
      replyId: string;
      text: string;
      mentions?: PrincipalRef[];
    }
  /** #1188: withdraw the caller's own reply — PATCH {baseVersionId,
   *  withdrawReply}. Withdrawing a resolved question's answer reopens it
   *  host-side in the same write. */
  | { kind: "withdrawReply"; markerId: string; replyId: string }
  /** #250 D2: Answer — ONE PATCH carrying `addReply` *and* `status:"resolved"`
   *  (the wire accepts both in one body). The reply text IS the answer; a bare
   *  `reply` deliberately leaves the question open (discussion, not decision). */
  | { kind: "answer"; markerId: string; text: string; mentions?: PrincipalRef[] }
  | { kind: "resolve"; markerId: string }
  /** #250 D2: Reopen — `status:"open"`, the mirror of `resolve`. "That answer
   *  didn't settle it." */
  | { kind: "reopen"; markerId: string }
  | { kind: "assign"; markerId: string; assignee: PrincipalRef | null }
  /** Phase 4: remove a question's / sign-off request's human requirement —
   *  PATCH {baseVersionId, requires: null}. Lowering is an editor's or the
   *  request's creator's act (the server's marker gate); an agent never. */
  | { kind: "liftRequirement"; markerId: string }
  /** P1-4/P1-5: accept a suggestion marker — PATCH {baseVersionId, action:"accept"}.
   *  The daemon applies the byte edit + removes the marker in one commit; the
   *  200 body is `{ versionId, content }` (no `marker` field — see
   *  `parseDecisionOpBody`). 409 `suggestion_orphaned` when the anchor no
   *  longer applies. */
  | { kind: "accept"; markerId: string }
  /** Reject a suggestion marker — PATCH {baseVersionId, action:"reject"}. Same
   *  response shape as `accept`; stays available even when the marker is
   *  orphaned. `reason` (#1171) is the decider's optional why: sent only when
   *  non-blank after trimming; the daemon records it in the decision's version
   *  and History reads it back. */
  | { kind: "reject"; markerId: string; reason?: string };

// ---------------------------------------------------------------------------
// State machine
// ---------------------------------------------------------------------------

export type MarkerOpState =
  | { status: "idle" }
  | {
      status: "posting";
      ws: string;
      path: string;
      op: MarkerOp;
      baseVersionId: string;
    }
  | {
      status: "succeeded";
      ws: string;
      path: string;
      op: MarkerOp;
      versionId: string;
      /** Issue #451: the id of the marker the op created or patched, from the
       *  response's `marker` echo. Absent for accept/reject (their response
       *  carries no marker — it was removed in the same commit). */
      markerId?: string;
      /** True when the daemon could not find the quoted text and placed the
       *  marker at a clamped fallback offset. The user's comment was saved but
       *  its anchor does not match the selection they made. */
      orphaned?: true;
    }
  | {
      // 412: op kept, UI reloads + re-maps anchor, offers retry.
      status: "stale";
      ws: string;
      path: string;
      op: MarkerOp;
      failure: ListFailure;
    }
  | {
      // 400 / 404 / 413 / transport: op kept for display + correction.
      status: "failed";
      ws: string;
      path: string;
      op: MarkerOp;
      failure: ListFailure;
    };

/**
 * Doc-scope guard for marker-op state (backlog e0ad732ea2de).
 *
 * Every non-idle state records the `ws`/`path` the op was issued against.
 * A consumer that renders an op's failure banner — whose Retry re-submits the
 * op — MUST read its state through this guard, because the banner's Retry
 * closure necessarily binds the CURRENT document's ws/path/base: `reset()` is
 * called on the ordinary doc-switch route (`loadDoc`), but it is not the only
 * route into a new document, and a banner left over from doc A would then
 * re-POST doc A's op against doc B, writing the marker into the WRONG
 * document. Data-integrity class, not cosmetic.
 *
 * Returns the state unchanged when the op belongs to `doc`, otherwise `idle` —
 * exactly the state the consumer would have seen had the store been reset on
 * the switch. Passing `doc: null` (no document loaded) always yields `idle`.
 *
 * Scoping does not discard the op: the store still holds it, so returning to
 * the original document restores its banner, Retry and composed text intact
 * (the binding invariant above).
 */
export function markerOpStateForDoc(
  state: MarkerOpState,
  doc: { ws: string; path: string } | null
): MarkerOpState {
  if (state.status === "idle") return state;
  if (doc === null) return { status: "idle" };
  return state.ws === doc.ws && state.path === doc.path ? state : { status: "idle" };
}

// ---------------------------------------------------------------------------
// Store interface
// ---------------------------------------------------------------------------

export interface MarkerOpStore {
  getState(): MarkerOpState;
  subscribe(listener: () => void): () => void;
  /**
   * Submit a marker op. Never rejects. Deduped — a second submit while one is
   * in flight returns the same promise so marker writes never overlap a stale
   * base. The UI must disable submit affordances while `status === "posting"`.
   */
  submit(
    ws: string,
    path: string,
    op: MarkerOp,
    baseVersionId: string
  ): Promise<void>;
  /**
   * Reset to idle and abort any in-flight request. Call before opening a new
   * document so late responses can't bleed state across docs.
   */
  reset(): void;
}

export interface MarkerOpStoreDeps {
  request: DaemonRequest;
  telemetry?: Telemetry;
  /** Abort the request after this many ms (default 5000). */
  timeoutMs?: number;
}

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

/** POST target for adding a new marker. */
export function markerOpPath(ws: string, path: string): string {
  return docReadPath(ws, path) + "/markers";
}

/** PATCH target for mutating a specific marker. */
export function markerPatchPath(ws: string, path: string, id: string): string {
  return markerOpPath(ws, path) + "/" + encodeURIComponent(id);
}

// ---------------------------------------------------------------------------
// 200-body parser — single returned marker + new versionId
// ---------------------------------------------------------------------------

/**
 * Validate-then-use parse of a POST/PATCH .../markers 200 body.
 * Returns null when the body is unusable (triggers unreachable failure).
 */
export function parseMarkerOpBody(
  raw: unknown
): { marker: Annotation; versionId: string } | null {
  if (raw === null || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;

  if (typeof rec["versionId"] !== "string") return null;

  const marker = parseAnnotation(rec["marker"]);
  if (marker === null) return null;

  return { marker, versionId: rec["versionId"] as string };
}

/**
 * Validate-then-use parse of an accept/reject PATCH 200 body. Unlike
 * `parseMarkerOpBody`, there is NO `marker` field here — the daemon applies
 * the suggestion's byte edit and removes the marker in the same commit, so
 * the decision response is just the new canonical `{ versionId, content }`.
 * The client never splices `content` itself (see annotation-controller.ts's
 * module doc comment); it is carried only so callers that want the bytes
 * without a second round trip can use them — the existing adopt pipeline
 * (`use-marker-op-adopt.ts`) re-fetches via `versionId` regardless.
 */
export function parseDecisionOpBody(
  raw: unknown
): { versionId: string; content: string } | null {
  if (raw === null || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;

  if (typeof rec["versionId"] !== "string") return null;
  if (typeof rec["content"] !== "string") return null;

  return { versionId: rec["versionId"] as string, content: rec["content"] as string };
}

// ---------------------------------------------------------------------------
// Telemetry helper: map op kind to event name
// ---------------------------------------------------------------------------

type MarkerTelemetryEvent =
  | "web.marker.add"
  | "web.marker.addSuggestion"
  | "web.marker.reply"
  | "web.marker.resolve"
  | "web.marker.assign"
  | "web.marker.accept"
  | "web.marker.reject";

function opToEvent(op: MarkerOp): MarkerTelemetryEvent {
  if (op.kind === "add") return "web.marker.add";
  if (op.kind === "addSuggestion") return "web.marker.addSuggestion";
  // #250: the question ops deliberately reuse the existing marker events
  // rather than minting three more keys — an Ask is an add, an Answer is a
  // reply that also resolves, a Reopen is a status flip. The one cost is that
  // `orphanedOnAdd` is not emitted for a question add (that tag is guarded on
  // `op.kind === "add"`); an observability gap, not a behaviour difference.
  if (op.kind === "addQuestion") return "web.marker.add";
  // #1188: editing or withdrawing your own reply is reply traffic too.
  if (
    op.kind === "reply" ||
    op.kind === "answer" ||
    op.kind === "editReply" ||
    op.kind === "withdrawReply"
  ) {
    return "web.marker.reply";
  }
  // Issue #451: a suggestion note is annotation text on an existing marker —
  // counted with replies rather than minting a new key (same precedent as the
  // #250 question ops above).
  if (op.kind === "suggestionNote") return "web.marker.reply";
  // Phase 4: lifting a requirement re-scopes who may close the thread — the
  // same family as re-addressing it, so it is counted with assign.
  if (op.kind === "assign" || op.kind === "liftRequirement") return "web.marker.assign";
  if (op.kind === "accept") return "web.marker.accept";
  if (op.kind === "reject") return "web.marker.reject";
  return "web.marker.resolve";
}

/**
 * Returns 'multi' when the quote spans more than one paragraph (contains a
 * blank-line boundary), otherwise 'single'. Empty/whitespace-only quotes are
 * treated as 'single'.
 */
export function spanKindForQuote(quote: string): "single" | "multi" {
  return quote.includes("\n\n") ? "multi" : "single";
}

/**
 * Returns true ONLY when the quote contains BOTH a table-syntax line (a line
 * whose trimmed content includes a pipe character) AND at least one non-table
 * prose line (a non-empty trimmed line that does NOT contain a pipe).
 *
 * Pure-table selections return false.
 * Pure-prose selections return false.
 * Only a genuine cross-boundary span that straddles a table and surrounding
 * prose returns true.
 *
 * Blank lines count as neither table nor prose and are ignored.
 *
 * IMPORTANT — PIPE-HEURISTIC LIMITATION: This predicate has no access to the
 * DOM, so it cannot confirm whether a pipe character is part of a GFM table or
 * ordinary prose (shell pipelines, "either | or", keyboard-shortcut notation).
 * Callers in the UI (selection-comment-affordance.tsx) MUST gate on an
 * additional DOM `<table>`-ancestor check before treating the result as
 * confirmed cross-region. When used here for telemetry (surface:'mixed'), the
 * tag is explicitly best-effort: it may include false positives for prose that
 * contains pipe characters, but this is acceptable for a low-cardinality
 * observability signal and documented as such. Do NOT rely solely on this
 * predicate for user-facing classification.
 */
export function quoteSpansProseAndTable(quote: string): boolean {
  const lines = quote.split("\n");
  let hasTable = false;
  let hasProse = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    if (trimmed.includes("|")) {
      hasTable = true;
    } else {
      hasProse = true;
    }
    if (hasTable && hasProse) return true;
  }
  return false;
}


// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createMarkerOpStore(deps: MarkerOpStoreDeps): MarkerOpStore {
  const telemetry = deps.telemetry ?? noopTelemetry;
  const timeoutMs = deps.timeoutMs ?? 5000;

  let state: MarkerOpState = { status: "idle" };
  const listeners = new Set<() => void>();

  let generation = 0;
  let inflight: Promise<void> | null = null;
  let activeController: AbortController | null = null;

  function setState(next: MarkerOpState): void {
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

  async function doSubmit(
    ws: string,
    path: string,
    op: MarkerOp,
    baseVersionId: string
  ): Promise<void> {
    const gen = generation;
    const telEvent = opToEvent(op);

    setState({ status: "posting", ws, path, op, baseVersionId });
    safeEmit(telEvent, {
      ws,
      event: "attempt",
      ...(telEvent === "web.marker.add" && op.kind === "add"
        ? {
            spanKind: spanKindForQuote(op.anchor.quote),
            ...(quoteSpansProseAndTable(op.anchor.quote)
              ? { surface: "mixed" as const }
              : {}),
          }
        : {}),
      ...(telEvent === "web.marker.addSuggestion" && op.kind === "addSuggestion"
        ? {
            spanKind: spanKindForQuote(op.anchor.quote),
            ...(quoteSpansProseAndTable(op.anchor.quote)
              ? { surface: "mixed" as const }
              : {}),
            ...(op.origin === "typeover" ? { source: "typeover" as const } : {}),
          }
        : {}),
    });
    const startedAt = Date.now();

    const controller = new AbortController();
    activeController = controller;
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    // Build request URL + init based on op kind.
    // Use the DaemonRequest-compatible init shape (signal: AbortSignal | undefined).
    type DaemonInit = {
      signal?: AbortSignal;
      method?: string;
      body?: string;
      headers?: Record<string, string>;
      keepalive?: boolean;
    };
    let url: string;
    let init: DaemonInit;
    const signal: AbortSignal = controller.signal;

    if (op.kind === "add") {
      url = markerOpPath(ws, path);
      init = {
        method: "POST",
        body: JSON.stringify({
          baseVersionId,
          type: "comment",
          anchor: {
            quote: op.anchor.quote,
            spliceByteOffset: op.anchor.spliceByteOffset,
          },
          payload: { text: op.text },
          ...(op.mentions !== undefined && op.mentions.length > 0 ? { mentions: op.mentions } : {}),
        }),
        headers: { "Content-Type": "application/json" },
        signal,
      };
    } else if (op.kind === "addSuggestion") {
      url = markerOpPath(ws, path);
      const suggestionPayload: {
        op: "replace" | "delete" | "insert";
        replacement?: string;
        text?: string;
      } = {
        op: op.payload.op,
      };
      if (op.payload.op === "replace" || op.payload.op === "insert") {
        suggestionPayload.replacement = op.payload.replacement;
      }
      if (op.note !== undefined && op.note.trim() !== "") {
        suggestionPayload.text = op.note;
      }
      const suggestionBody = JSON.stringify({
        baseVersionId,
        type: "suggestion",
        anchor: {
          quote: op.anchor.quote,
          spliceByteOffset: op.anchor.spliceByteOffset,
        },
        payload: suggestionPayload,
        ...(op.mentions !== undefined && op.mentions.length > 0 ? { mentions: op.mentions } : {}),
      });
      init = {
        method: "POST",
        body: suggestionBody,
        headers: { "Content-Type": "application/json" },
        signal,
        // Issue #451: a type-over is flushed from `pagehide`/
        // `visibilitychange` too (document-view.tsx) — keepalive lets that
        // POST finish after the tab is gone instead of being cancelled with
        // it. Type-over only, and only under the browsers' 64 KiB keepalive
        // body cap: past it `fetch` rejects outright, which would turn a
        // large pasted type-over into a failed save even with the page open.
        ...(op.origin === "typeover" && fitsKeepalive(suggestionBody) ? { keepalive: true } : {}),
      };
    } else if (op.kind === "addQuestion") {
      // #250 D1: no format change — the envelope the contract has carried
      // since v1. `options` is omitted entirely when the Choices list is
      // empty, and `assignedTo` when nobody was picked, mirroring the
      // existing `mentions.length > 0` convention.
      url = markerOpPath(ws, path);
      init = {
        method: "POST",
        body: JSON.stringify({
          baseVersionId,
          type: "question",
          anchor: {
            quote: op.anchor.quote,
            spliceByteOffset: op.anchor.spliceByteOffset,
          },
          payload: {
            prompt: op.prompt,
            ...(op.options !== undefined && op.options.length > 0
              ? { options: op.options }
              : {}),
            // #250 D3: provenance lives INSIDE the payload (`QuestionPayload.kind`),
            // which is where the contract's validator reads it and where an old
            // build already tolerates it.
            ...(op.questionKind !== undefined ? { kind: op.questionKind } : {}),
          },
          ...(op.assignedTo !== undefined ? { assignedTo: op.assignedTo } : {}),
          // Phase 4: the key travels only when a requirement was chosen.
          ...(op.requires !== undefined ? { requires: op.requires } : {}),
          ...(op.mentions !== undefined && op.mentions.length > 0 ? { mentions: op.mentions } : {}),
        }),
        headers: { "Content-Type": "application/json" },
        signal,
      };
    } else if (op.kind === "reply") {
      url = markerPatchPath(ws, path, op.markerId);
      init = {
        method: "PATCH",
        body: JSON.stringify({
          baseVersionId,
          addReply: {
            text: op.text,
            ...(op.mentions !== undefined && op.mentions.length > 0 ? { mentions: op.mentions } : {}),
          },
        }),
        headers: { "Content-Type": "application/json" },
        signal,
      };
    } else if (op.kind === "editReply") {
      // #1188: same `mentions` rule as the `reply` branch — sent only when
      // non-empty.
      url = markerPatchPath(ws, path, op.markerId);
      init = {
        method: "PATCH",
        body: JSON.stringify({
          baseVersionId,
          editReply: {
            replyId: op.replyId,
            text: op.text,
            ...(op.mentions !== undefined && op.mentions.length > 0 ? { mentions: op.mentions } : {}),
          },
        }),
        headers: { "Content-Type": "application/json" },
        signal,
      };
    } else if (op.kind === "withdrawReply") {
      url = markerPatchPath(ws, path, op.markerId);
      init = {
        method: "PATCH",
        body: JSON.stringify({
          baseVersionId,
          withdrawReply: { replyId: op.replyId },
        }),
        headers: { "Content-Type": "application/json" },
        signal,
      };
    } else if (op.kind === "answer") {
      // #250 D2: reply + resolve in ONE PATCH — one version, one audit row.
      // The `addReply`/`mentions` nesting is identical to the `reply` branch
      // above; `status` is what makes it an Answer.
      url = markerPatchPath(ws, path, op.markerId);
      init = {
        method: "PATCH",
        body: JSON.stringify({
          baseVersionId,
          addReply: {
            text: op.text,
            ...(op.mentions !== undefined && op.mentions.length > 0 ? { mentions: op.mentions } : {}),
          },
          status: "resolved",
        }),
        headers: { "Content-Type": "application/json" },
        signal,
      };
    } else if (op.kind === "reopen") {
      url = markerPatchPath(ws, path, op.markerId);
      init = {
        method: "PATCH",
        body: JSON.stringify({
          baseVersionId,
          status: "open",
        }),
        headers: { "Content-Type": "application/json" },
        signal,
      };
    } else if (op.kind === "suggestionNote") {
      url = markerPatchPath(ws, path, op.markerId);
      const notePayload: { op: "replace" | "delete" | "insert"; replacement?: string; text?: string } = {
        op: op.payload.op,
      };
      if (op.payload.op === "replace" || op.payload.op === "insert") {
        notePayload.replacement = op.payload.replacement;
      }
      // Same rule as addSuggestion above: a blank note is no note (and a
      // PATCH without `text` clears one that was there).
      if (op.note.trim() !== "") notePayload.text = op.note;
      init = {
        method: "PATCH",
        body: JSON.stringify({ baseVersionId, payload: notePayload }),
        headers: { "Content-Type": "application/json" },
        signal,
      };
    } else if (op.kind === "assign") {
      url = markerPatchPath(ws, path, op.markerId);
      init = {
        method: "PATCH",
        body: JSON.stringify({
          baseVersionId,
          assignedTo: op.assignee,
        }),
        headers: { "Content-Type": "application/json" },
        signal,
      };
    } else if (op.kind === "liftRequirement") {
      // Phase 4: `requires: null` lifts; an absent key would keep it.
      url = markerPatchPath(ws, path, op.markerId);
      init = {
        method: "PATCH",
        body: JSON.stringify({ baseVersionId, requires: null }),
        headers: { "Content-Type": "application/json" },
        signal,
      };
    } else if (op.kind === "accept" || op.kind === "reject") {
      // P1-4/P1-5: decision PATCH — daemon contract is exactly
      // { baseVersionId, action: "accept" | "reject" }, no other mutation
      // fields; a reject may add a non-blank `reason` (#1171). A blank one
      // sends no key at all.
      const reason = op.kind === "reject" ? op.reason?.trim() ?? "" : "";
      url = markerPatchPath(ws, path, op.markerId);
      init = {
        method: "PATCH",
        body: JSON.stringify({
          baseVersionId,
          action: op.kind,
          ...(reason !== "" ? { reason } : {}),
        }),
        headers: { "Content-Type": "application/json" },
        signal,
      };
    } else if (op.kind === "resolve") {
      url = markerPatchPath(ws, path, op.markerId);
      init = {
        method: "PATCH",
        body: JSON.stringify({
          baseVersionId,
          status: "resolved",
        }),
        headers: { "Content-Type": "application/json" },
        signal,
      };
    } else {
      // #250: this chain used to END at the resolve branch, so EVERY op kind
      // carrying a `markerId` fell into it and silently PATCHed
      // `status:"resolved"` — an `answer` would have discarded its text. The
      // exhaustiveness check makes the next op kind a compile error instead.
      const unreachable: never = op;
      throw new Error(`unhandled marker op: ${JSON.stringify(unreachable)}`);
    }

    let res: Response;
    try {
      res = await deps.request(url, init);
    } catch {
      clearTimeout(timer);
      if (gen !== generation) return; // doc-switch/reset after op started
      setState({ status: "failed", ws, path, op, failure: { kind: "unreachable" } });
      safeEmit(telEvent, {
        ws,
        event: "error",
        errorCode: "unreachable",
        editsPreserved: true,
        ...(op.kind === "addSuggestion" && op.origin === "typeover" ? { source: "typeover" as const } : {}),
      });
      return;
    }

    let body: unknown = null;
    let jsonParseError = false;
    try {
      body = await res.json();
    } catch {
      jsonParseError = true;
      body = null;
      // Diagnostic trace: the daemon responded but the body was not valid JSON.
      // This is a server-contract defect, not a connectivity issue.
      console.warn(
        `[marker-op] HTTP ${res.status} body could not be parsed as JSON — server returned malformed response`
      );
    } finally {
      clearTimeout(timer);
    }

    if (gen !== generation) return; // drop late response after reset/doc-switch

    if (!res.ok) {
      if (isErrorEnvelope(body)) {
        // #1188: a reply id the document no longer holds (withdrawn in
        // another window) is terminal, not stale — resubmitting the same op
        // can never succeed, so it must not get the "Catching up" banner.
        const replyGone = body.code === "precondition_failed" && body.detail === "reply_not_found";
        if (body.code === "precondition_failed" && !replyGone) {
          setState({
            status: "stale",
            ws,
            path,
            op,
            failure: { kind: "envelope", envelope: body },
          });
          safeEmit(telEvent, {
            ws,
            event: "stale",
            editsPreserved: true,
            textPreservedOnConflict: 1,
            ...(op.kind === "addSuggestion" && op.origin === "typeover" ? { source: "typeover" as const } : {}),
          });
        } else {
          setState({
            status: "failed",
            ws,
            path,
            op,
            failure: { kind: "envelope", envelope: body },
          });
          safeEmit(telEvent, {
            ws,
            event: "error",
            errorCode: body.code,
            editsPreserved: true,
            ...(op.kind === "addSuggestion" && op.origin === "typeover" ? { source: "typeover" as const } : {}),
          });
        }
      } else {
        // Daemon was reached (HTTP response received) but body is not a valid
        // error envelope — a server-contract defect, not a connectivity issue.
        console.warn(
          `[marker-op] HTTP ${res.status} non-OK response body is not a valid error envelope — server returned malformed response`
        );
        setState({ status: "failed", ws, path, op, failure: { kind: "malformed-response" } });
        safeEmit(telEvent, {
          ws,
          event: "error",
          errorCode: "malformed_response",
          editsPreserved: true,
          ...(op.kind === "addSuggestion" && op.origin === "typeover" ? { source: "typeover" as const } : {}),
        });
      }
      return;
    }

    // 2xx but body failed JSON parsing (logged above with diagnostic).
    if (jsonParseError) {
      setState({ status: "failed", ws, path, op, failure: { kind: "malformed-response" } });
      safeEmit(telEvent, {
        ws,
        event: "error",
        errorCode: "malformed_response",
        editsPreserved: true,
        ...(op.kind === "addSuggestion" && op.origin === "typeover" ? { source: "typeover" as const } : {}),
      });
      return;
    }

    // P1-4/P1-5: accept/reject 200 bodies are `{ versionId, content }` — no
    // `marker` field (the daemon removed the marker in the same commit), so
    // they can never carry `orphaned:true` on success. Every other op kind
    // keeps the existing marker-echoing body shape.
    let versionId: string;
    let orphaned: true | undefined;
    let markerId: string | undefined;
    if (op.kind === "accept" || op.kind === "reject") {
      const parsed = parseDecisionOpBody(body);
      if (parsed === null) {
        // Daemon returned 200 with valid JSON but the body fails contract
        // validation (missing versionId/content) — server-contract defect.
        console.warn(
          "[marker-op] 2xx decision response body failed contract validation — server returned malformed response"
        );
        setState({ status: "failed", ws, path, op, failure: { kind: "malformed-response" } });
        safeEmit(telEvent, {
          ws,
          event: "error",
          errorCode: "malformed_response",
          editsPreserved: true,
        });
        return;
      }
      versionId = parsed.versionId;
      orphaned = undefined;
    } else {
      const parsed = parseMarkerOpBody(body);
      if (parsed === null) {
        // Daemon returned 200 with valid JSON but the body fails contract validation
        // (missing versionId or invalid marker shape) — server-contract defect.
        console.warn(
          "[marker-op] 2xx response body failed contract validation — server returned malformed response"
        );
        setState({ status: "failed", ws, path, op, failure: { kind: "malformed-response" } });
        safeEmit(telEvent, {
          ws,
          event: "error",
          errorCode: "malformed_response",
          editsPreserved: true,
          ...(op.kind === "addSuggestion" && op.origin === "typeover" ? { source: "typeover" as const } : {}),
        });
        return;
      }
      versionId = parsed.versionId;
      orphaned = parsed.marker.orphaned === true ? true : undefined;
      markerId = parsed.marker.id;
    }

    setState({
      status: "succeeded",
      ws,
      path,
      op,
      versionId,
      ...(markerId !== undefined ? { markerId } : {}),
      ...(orphaned !== undefined ? { orphaned } : {}),
    });
    safeEmit(telEvent, {
      ws,
      event: "success",
      latencyMs: Date.now() - startedAt,
      ...(telEvent === "web.marker.add" && op.kind === "add"
        ? {
            spanKind: spanKindForQuote(op.anchor.quote),
            ...(quoteSpansProseAndTable(op.anchor.quote)
              ? { surface: "mixed" as const }
              : {}),
            ...(orphaned ? { orphanedOnAdd: 1 as const } : {}),
          }
        : {}),
      ...(telEvent === "web.marker.addSuggestion" && op.kind === "addSuggestion"
        ? {
            spanKind: spanKindForQuote(op.anchor.quote),
            ...(quoteSpansProseAndTable(op.anchor.quote)
              ? { surface: "mixed" as const }
              : {}),
            ...(orphaned ? { orphanedOnAdd: 1 as const } : {}),
            ...(op.origin === "typeover" ? { source: "typeover" as const } : {}),
          }
        : {}),
      ...(orphaned && telEvent !== "web.marker.add" && telEvent !== "web.marker.addSuggestion"
        ? { orphanedOnPatch: 1 as const }
        : {}),
    });
  }

  function submit(
    ws: string,
    path: string,
    op: MarkerOp,
    baseVersionId: string
  ): Promise<void> {
    if (inflight !== null) {
      // Single op at a time — drop the new args and return the in-flight promise.
      // The UI must disable the submit affordance while posting, so this branch
      // should only be hit by programmatic double-fires.
      return inflight;
    }
    inflight = doSubmit(ws, path, op, baseVersionId)
      .catch(() => {
        // doSubmit is written to never throw; this is the last-resort net.
        setState({ status: "failed", ws, path, op, failure: { kind: "unreachable" } });
        const telEvent = opToEvent(op);
        safeEmit(telEvent, {
          ws,
          event: "error",
          errorCode: "unreachable",
          editsPreserved: true,
          ...(op.kind === "addSuggestion" && op.origin === "typeover" ? { source: "typeover" as const } : {}),
        });
      })
      .then(() => {
        inflight = null;
      });
    return inflight;
  }

  function reset(): void {
    generation += 1;
    activeController?.abort();
    activeController = null;
    inflight = null;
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
    submit,
    reset,
  };
}
