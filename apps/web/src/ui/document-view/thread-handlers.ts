import type { Dispatch, MouseEvent as ReactMouseEvent, RefObject, SetStateAction } from "react";
import type { Annotation, MarkerRequirement, PrincipalRef } from "@draftmesh/contracts";
import type { Telemetry } from "../../connection/telemetry";
import type { DaemonRequest } from "../../connection/connection-store";
import { docReadPath, parseDocReadBody, type DocReadState, type DocReadStore } from "../../workspaces/doc-read-store";
import { versionContentPath } from "../../workspaces/doc-history-store";
import type { MarkerOpStore } from "../../workspaces/marker-op-store";
import type { CurrentPrincipal } from "../../workspaces/identity-store";
import type { QuestionCandidate } from "../../workspaces/questions-store";
import {
  anchorStillValid,
  submitComment,
  submitSuggestion,
  submitAccept,
  submitReject,
} from "../../editor/anchor-hints";
import { isReplyGoneFailure } from "../../workspaces/approval-failure-message";
import type { CompareLoad } from "../signoff-compare";
import type { ContextComparePair } from "../comment-context-compare";
import { filterThreads, isOpenThread, type ThreadFilter } from "../comments-filters";
import type { SuggestionComposerPayload } from "../suggestion-composer";
import { isHeaderOnlyMarker } from "./helpers";
import type { useComposerState } from "./use-panel-state";
import type { useProseInteraction } from "./use-prose-interaction";

/**
 * The comment-thread handlers of `DocumentView` (the marker-op submits, reply /
 * resolve / accept / reject, chip and marker navigation, the in-place
 * suggestion menu and the context compare), moved verbatim (#1407 Phase 3)
 * into a factory called on every render at the position the group held and
 * destructured to the same names. Never memoized: each render gets fresh
 * closures over that render's values, exactly as the declarations had. The
 * marker-op settle gate stays in the component; these handlers reach it only
 * through the gated `markerOpStore`, `flushNow`,
 * `flushPendingSuggestionsAndWait`, `isDirtyNow` and `markerAdopt` passed in.
 */
export function threadHandlers({
  state,
  props,
  commentCompareGenRef,
  flushPendingSuggestionsAndWait,
  composing,
  flushNow,
  markerAdopt,
  docText,
  setAnchorStale,
  markerOpStore,
  baseRef,
  docReadStore,
  isDirtyNow,
  setSelectedMarkerId,
  telemetry,
  canEditByCapability,
  proseContainerRef,
  setSuggestionMenu,
  expandCommentsPanel,
  setFlashedMarkerId,
  effectiveThreadFilterRef,
  chooseThreadFilter,
  suggestPosting,
}: {
  state: DocReadState;
  props: { request: DaemonRequest; currentPrincipal?: CurrentPrincipal | null; soloWorkspace?: boolean };
  commentCompareGenRef: RefObject<number>;
  flushPendingSuggestionsAndWait: () => Promise<void>;
  composing: ReturnType<typeof useComposerState>["composing"];
  flushNow: () => Promise<{ ok: boolean }>;
  markerAdopt: { editingLocked: boolean };
  docText: () => string | null;
  setAnchorStale: Dispatch<SetStateAction<boolean>>;
  markerOpStore: MarkerOpStore;
  baseRef: RefObject<string>;
  docReadStore: DocReadStore;
  isDirtyNow: () => boolean;
  setSelectedMarkerId: Dispatch<SetStateAction<string | null>>;
  telemetry: Telemetry | undefined;
  canEditByCapability: boolean;
  proseContainerRef: RefObject<HTMLDivElement | null>;
  setSuggestionMenu: ReturnType<typeof useProseInteraction>["setSuggestionMenu"];
  expandCommentsPanel: () => void;
  setFlashedMarkerId: Dispatch<SetStateAction<string | null>>;
  effectiveThreadFilterRef: RefObject<ThreadFilter>;
  chooseThreadFilter: (ws: string, path: string, filter: ThreadFilter) => void;
  suggestPosting: boolean;
}) {
  /**
   * #741 D14: the two sides of a comment's **See what changed** — the version
   * its host stamped on it, and the document now from one fresh read (saved
   * server bytes on both sides, the History compare's rule; never the editor's
   * buffer). A version this host does not hold (a comment synced in from
   * another host) fails, and the card says so.
   */
  async function handleLoadContextCompare(versionId: string): Promise<CompareLoad<ContextComparePair>> {
    if (state.status !== "loaded") return { status: "dropped" };
    const { ws, path } = state;
    const gen = commentCompareGenRef.current;
    const readVersion = async (): Promise<string | null> => {
      const res = await props.request(versionContentPath(ws, path, versionId));
      if (!res.ok) return null;
      const body = (await res.json()) as Record<string, unknown>;
      return typeof body["content"] === "string" ? body["content"] : null;
    };
    const readNow = async (): Promise<string | null> => {
      const res = await props.request(docReadPath(ws, path), { cache: "no-store" });
      if (!res.ok) return null;
      return parseDocReadBody(await res.json())?.content ?? null;
    };
    try {
      const [older, newer] = await Promise.all([readVersion(), readNow()]);
      if (commentCompareGenRef.current !== gen) return { status: "dropped" };
      return older === null || newer === null ? { status: "failed" } : { status: "ok", value: { older, newer } };
    } catch {
      return commentCompareGenRef.current !== gen ? { status: "dropped" } : { status: "failed" };
    }
  }

  /**
   * Review iteration 1 (marker-byte divergence BLOCKING fix). Replaces the
   * old client-side "local splice" — see annotation-controller.ts's module
   * doc comment for why the client can no longer fabricate marker bytes
   * itself. `markerAdopt` (above) owns turning a successful op into the
   * daemon's canonical bytes landing in the buffer; this handler's only job
   * is to submit the op, guarded by:
   *   - the dirty-gate (required-fix #1): marker ops may only START on a
   *     clean, saved buffer. The "Comment on selection"/reply/resolve UI
   *     affordances are already disabled while dirty or while a prior op is
   *     still posting/adopting (`annotatingDisabled`, includes
   *     `markerAdopt.editingLocked` below) — this is a defense-in-depth
   *     repeat of that same gate directly in the handler.
   *   - the stale-anchor guard (type-design-analyzer Finding 3): the
   *     composer is a non-modal sibling panel, so nothing stops the user
   *     from editing the buffer after opening it but before submitting.
   *     Verify the quoted text is still exactly where it was; degrade to a
   *     no-op (surfacing `anchorStale` for the composer to show, matching the
   *     existing trust-boundary "no-op rather than corrupt/guess" posture)
   *     rather than asking the daemon to splice at a stale offset. This is
   *     NOT made moot by `editingLocked`: that lock only covers the
   *     in-flight-request/adopt window AFTER submission, never the pre-submit
   *     composing window.
   *
   * Phase 2b: awaits `flushPendingSuggestionsAndWait()` FIRST (no-op outside
   * suggest mode), so a comment can never race a suggest-flush POST still in
   * flight against the same `markerOpStore`. The guards below (`composing`,
   * `dirty`, `markerAdopt.editingLocked`) are read from closure AFTER that
   * await, so in principle they could reflect a stale render — in practice
   * this is safe: suggest-mode capture never dirties the CM6 buffer, and the
   * affordances that reach this handler are disabled while a drain is
   * running (`annotatingDisabled` now includes `suggestPosting`), so by the
   * time the await resolves either nothing has changed or the UI already
   * refused to call this handler again.
   */
  async function handleSubmitComment(text: string, mentions: PrincipalRef[]): Promise<void> {
    await flushPendingSuggestionsAndWait();
    if (composing === null || state.status !== "loaded") return;
    const { anchor } = composing;
    if (!(await flushNow()).ok || markerAdopt.editingLocked) return;
    // #1461 U5.2 (spec §7.6): validated against the live surface's content,
    // which `flushNow` just made the saved bytes — never the hidden CM, so the
    // guard survives that buffer's deletion. `unverifiableAnchor` (HTML
    // doc-frame, unlocatable selection) points past end-of-document BY
    // DESIGN, so this check could only ever fail for it — running it would
    // silently swallow the comment instead of recording the orphaned marker
    // the mapping already decided on.
    const current = docText();
    if (composing.unverifiableAnchor !== true && (current === null || !anchorStillValid(current, anchor))) {
      setAnchorStale(true);
      return;
    }
    setAnchorStale(false);
    await submitComment(markerOpStore, state.ws, state.path, anchor, text, baseRef.current, mentions);
  }

  /** #250 D1: mirrors `handleSubmitComment` guard for guard — flush-first
   *  await, dirty/editingLocked gate, stale-anchor re-check — and submits an
   *  `addQuestion` op. It calls `markerOpStore.submit` directly rather than
   *  through an `annotation-controller` helper: the op is the whole payload,
   *  there is nothing for a wrapper to add. */
  async function handleSubmitQuestion(draft: {
    prompt: string;
    options: string[];
    assignedTo: PrincipalRef | null;
    mentions: PrincipalRef[];
    requires?: MarkerRequirement;
  }): Promise<void> {
    await flushPendingSuggestionsAndWait();
    if (composing === null || state.status !== "loaded") return;
    const { anchor } = composing;
    if (!(await flushNow()).ok || markerAdopt.editingLocked) return;
    // #1461 U5.2: against the live surface's content (see handleSubmitComment).
    const current = docText();
    if (composing.unverifiableAnchor !== true && (current === null || !anchorStillValid(current, anchor))) {
      setAnchorStale(true);
      return;
    }
    setAnchorStale(false);
    await markerOpStore.submit(
      state.ws,
      state.path,
      {
        kind: "addQuestion",
        anchor,
        prompt: draft.prompt,
        ...(draft.options.length > 0 ? { options: draft.options } : {}),
        ...(draft.assignedTo !== null ? { assignedTo: draft.assignedTo } : {}),
        // Phase 4: the composer's "Who decides", sent only when set.
        ...(draft.requires !== undefined ? { requires: draft.requires } : {}),
        mentions: draft.mentions,
      },
      baseRef.current
    );
  }

  /** P1-2: mirrors `handleSubmitComment` exactly (same dirty/editingLocked
   *  guard, stale-anchor check, and Phase 2b flush-first await), submitting
   *  an `addSuggestion` op instead of `add`. */
  async function handleSubmitSuggestion(
    payload: SuggestionComposerPayload,
    note: string,
    mentions: PrincipalRef[]
  ): Promise<void> {
    await flushPendingSuggestionsAndWait();
    if (composing === null || state.status !== "loaded") return;
    const { anchor } = composing;
    if (!(await flushNow()).ok || markerAdopt.editingLocked) return;
    // #1461 U5.2: against the live surface's content (see handleSubmitComment).
    const current = docText();
    if (current === null || !anchorStillValid(current, anchor)) {
      setAnchorStale(true);
      return;
    }
    setAnchorStale(false);
    // #1458: a code selection's payload may become the whole-block replace.
    const rewritten = composing.code?.rewrite(payload);
    if (rewritten !== undefined && "refused" in rewritten) return;
    await submitSuggestion(
      markerOpStore,
      state.ws,
      state.path,
      rewritten?.anchor ?? anchor,
      rewritten?.payload ?? payload,
      note,
      baseRef.current,
      mentions
    );
  }

  async function handleReply(markerId: string, text: string, mentions: PrincipalRef[]): Promise<void> {
    await flushPendingSuggestionsAndWait();
    if (state.status !== "loaded") return;
    // Dirty-gate + in-flight/adopt-pending gate (defense in depth — see
    // handleSubmitComment's doc comment; `annotatingDisabled` already keeps
    // the UI from invoking this in either state).
    if (!(await flushNow()).ok || markerAdopt.editingLocked) {
      return Promise.reject(new Error("cannot reply until edits are saved and marker operations settle"));
    }
    await markerOpStore.submit(state.ws, state.path, { kind: "reply", markerId, text, mentions }, baseRef.current);
    const opState = markerOpStore.getState();
    if (opState.status !== "succeeded") {
      return Promise.reject(new Error("marker op did not succeed"));
    }
  }

  /** #1188: reword the viewer's own reply. Mirrors {@link handleReply} guard
   *  for guard, including the rejection on a non-succeeded op — the chip keeps
   *  the edit composer open with the typed text when this promise rejects. */
  async function handleEditReply(
    markerId: string,
    replyId: string,
    text: string,
    mentions: PrincipalRef[]
  ): Promise<void> {
    await flushPendingSuggestionsAndWait();
    if (state.status !== "loaded") return;
    if (!(await flushNow()).ok || markerAdopt.editingLocked) {
      return Promise.reject(new Error("cannot edit a reply until edits are saved and marker operations settle"));
    }
    await markerOpStore.submit(
      state.ws,
      state.path,
      { kind: "editReply", markerId, replyId, text, mentions },
      baseRef.current
    );
    const opState = markerOpStore.getState();
    if (opState.status !== "succeeded") {
      refreshIfReplyGone(opState);
      return Promise.reject(new Error("marker op did not succeed"));
    }
  }

  /** #1188: withdraw the viewer's own reply (the chip has already asked
   *  "Remove / Keep"). Same guards as {@link handleReply}. */
  async function handleWithdrawReply(markerId: string, replyId: string): Promise<void> {
    await flushPendingSuggestionsAndWait();
    if (state.status !== "loaded") return;
    if (!(await flushNow()).ok || markerAdopt.editingLocked) {
      return Promise.reject(new Error("cannot withdraw a reply until edits are saved and marker operations settle"));
    }
    await markerOpStore.submit(
      state.ws,
      state.path,
      { kind: "withdrawReply", markerId, replyId },
      baseRef.current
    );
    const opState = markerOpStore.getState();
    if (opState.status !== "succeeded") {
      refreshIfReplyGone(opState);
      return Promise.reject(new Error("marker op did not succeed"));
    }
  }

  /** #1188: an Edit / Withdraw on a reply already removed elsewhere is
   *  terminal (the store reports it `failed`, never `stale`). Pull the
   *  document's current content so the gone reply — and the chip's open edit
   *  or Remove step on it — leaves the card. */
  function refreshIfReplyGone(opState: ReturnType<typeof markerOpStore.getState>): void {
    if (opState.status !== "failed" || !isReplyGoneFailure(opState.failure)) return;
    if (state.status !== "loaded") return;
    void docReadStore.trySilentRefresh(state.ws, state.path);
  }

  /** Issue #250 D2: Answer — reply + resolve in ONE op. Mirrors
   *  {@link handleReply} guard for guard, INCLUDING the rejection on a
   *  non-succeeded op: AnnotationChip keeps the typed answer armed for
   *  correction when this promise rejects, so swallowing the failure here
   *  would silently lose what somebody wrote.
   *
   *  `mentions` is optional because the choice-button path has none — a label
   *  the author picked carries no @-names. */
  async function handleAnswer(
    markerId: string,
    text: string,
    mentions?: PrincipalRef[]
  ): Promise<void> {
    await flushPendingSuggestionsAndWait();
    if (state.status !== "loaded") return;
    if (!(await flushNow()).ok || markerAdopt.editingLocked) {
      return Promise.reject(new Error("cannot answer until edits are saved and marker operations settle"));
    }
    await markerOpStore.submit(
      state.ws,
      state.path,
      { kind: "answer", markerId, text, ...(mentions !== undefined ? { mentions } : {}) },
      baseRef.current
    );
    const opState = markerOpStore.getState();
    if (opState.status !== "succeeded") {
      return Promise.reject(new Error("marker op did not succeed"));
    }
  }

  // Phase 2b: the four sync, void-returning marker-op handlers below wrap
  // their existing body in `flushPendingSuggestionsAndWait().then(...)` —
  // the body re-reads `state`/`baseRef.current` at run time already, so this
  // is the same "flush any pending suggest-capture POSTs before starting a
  // new marker op against the same store" ordering as the async handlers
  // above, just via `.then` instead of `await` (these callers expect `void`,
  // not a `Promise`).

  /** `onOutcome` (#406 P1) reports whether the resolve actually landed, so the
   *  panel can withdraw the grace window it opened optimistically on the
   *  click. Optional: every other caller wants the old fire-and-forget. */
  function handleResolve(markerId: string, onOutcome?: (resolved: boolean) => void): void {
    void flushPendingSuggestionsAndWait().then(async () => {
      if (state.status !== "loaded") {
        onOutcome?.(false);
        return;
      }
      if (!(await flushNow()).ok || markerAdopt.editingLocked) {
        onOutcome?.(false);
        return;
      }
      const { ws, path } = state;
      await markerOpStore.submit(ws, path, { kind: "resolve", markerId }, baseRef.current);
      onOutcome?.(markerOpStore.getState().status === "succeeded");
    });
  }

  /** Issue #250 D2: Reopen — the mirror of {@link handleResolve}, status only. */
  function handleReopen(markerId: string): void {
    void flushPendingSuggestionsAndWait().then(async () => {
      if (state.status !== "loaded") return;
      if (!(await flushNow()).ok || markerAdopt.editingLocked) return;
      const { ws, path } = state;
      void markerOpStore.submit(ws, path, { kind: "reopen", markerId }, baseRef.current);
    });
  }

  /** Issue #250 D3: "Track as question" — promote a DETECTED candidate to an
   *  ordinary question marker anchored on the sentence it was found in, with
   *  `payload.kind:"heuristic"` so its provenance stays visible later.
   *
   *  Deliberately NOT optimistic: the row disappears when the daemon's next
   *  canonical read says the candidate is now an existing anchor (D3's
   *  de-duplication), which the version bump this op causes already triggers.
   *  Hiding it locally first would hide it just as readily when the write
   *  failed. */
  function handleTrackQuestion(candidate: QuestionCandidate): void {
    void flushPendingSuggestionsAndWait().then(async () => {
      if (state.status !== "loaded") return;
      if (!(await flushNow()).ok || markerAdopt.editingLocked) return;
      const { ws, path } = state;
      void markerOpStore.submit(
        ws,
        path,
        {
          kind: "addQuestion",
          anchor: { quote: candidate.quote, spliceByteOffset: candidate.spliceByteOffset },
          prompt: candidate.text,
          questionKind: "heuristic",
        },
        baseRef.current
      );
    });
  }

  function handleAssign(markerId: string, assignee: PrincipalRef | null): void {
    void flushPendingSuggestionsAndWait().then(async () => {
      if (state.status !== "loaded") return;
      if (!(await flushNow()).ok || markerAdopt.editingLocked) return;
      const { ws, path } = state;
      void markerOpStore.submit(ws, path, { kind: "assign", markerId, assignee }, baseRef.current);
    });
  }

  /** Phase 4: remove a question's / sign-off request's human requirement
   *  (`requires: null`). Same flush-first guards as handleAssign. */
  function handleRemoveRequirement(markerId: string): void {
    void flushPendingSuggestionsAndWait().then(async () => {
      if (state.status !== "loaded") return;
      if (!(await flushNow()).ok || markerAdopt.editingLocked) return;
      const { ws, path } = state;
      void markerOpStore.submit(ws, path, { kind: "liftRequirement", markerId }, baseRef.current);
    });
  }

  /** P1-4/P1-5: mirrors handleResolve exactly (same dirty/editingLocked
   *  guards, baseRef.current, Phase 2b flush-first wrapper) — accepts a
   *  suggestion marker via the submitAccept wrapper. The daemon applies the
   *  byte edit and removes the marker in one commit; the client never
   *  splices — it adopts the canonical bytes via the existing markerAdopt
   *  pipeline. */
  function handleAccept(markerId: string): void {
    // #1461 U5.2 (spec §7.1): dirtiness read live from the surface.
    if (isDirtyNow()) return;
    void flushPendingSuggestionsAndWait().then(async () => {
      if (state.status !== "loaded") return;
      if (isDirtyNow()) return;
      if (!(await flushNow()).ok || markerAdopt.editingLocked) return;
      if (isDirtyNow()) return;
      const { ws, path } = state;
      void submitAccept(markerOpStore, ws, path, markerId, baseRef.current);
    });
  }

  /** Mirrors {@link handleAccept}, rejecting the suggestion instead.
   *  #1171: `reason` is the optional text from the Reject step; the op
   *  carries it only when non-blank (see `submitReject`). */
  function handleReject(markerId: string, reason?: string): void {
    if (isDirtyNow()) return;
    void flushPendingSuggestionsAndWait().then(async () => {
      if (state.status !== "loaded") return;
      if (isDirtyNow()) return;
      if (!(await flushNow()).ok || markerAdopt.editingLocked) return;
      if (isDirtyNow()) return;
      const { ws, path } = state;
      void submitReject(markerOpStore, ws, path, markerId, baseRef.current, reason);
    });
  }

  /** OPEN threads in chip/body-marker numbering order — computed fresh from
   *  the live `state` at call time (mirrors handleResolve/handleReply's own
   *  freshly-read pattern), shared by the two nav handlers below.
   *
   *  Epic #406: this is `isOpenThread`, the SAME predicate the panel list, the
   *  margin and the body-marker layer number themselves by. It has to be: chip
   *  N in the panel and body marker N in the prose are the same comment, and
   *  the moment resolved threads left the list they had to leave this too or
   *  chip→marker nav would land on the wrong one.
   *
   *  P1-4/P1-5: orphaned suggestions stay (disabled Accept + a reason, Reject
   *  still available); orphaned non-suggestions do not. Sign-off markers are
   *  excluded by `isThreadMarker` — they render in the header and the panel's
   *  own ask block, never as a numbered chip. */
  function currentValidMarkers(): Annotation[] {
    if (state.status !== "loaded") return [];
    return state.markers
      .filter((m) => !isHeaderOnlyMarker(m))
      .filter(isOpenThread)
      .slice()
      .sort((a, b) => a.spliceByteOffset - b.spliceByteOffset);
  }

  /** WEB-011: chip→marker nav — the chip's number badge (in the aside list or
   *  the in-place margin) was activated. Scrolls the matching body marker
   *  into view; best-effort (a body marker may not exist, e.g. its position
   *  couldn't be resolved this render pass). */
  function handleChipActivate(markerId: string): void {
    if (state.status !== "loaded") return;
    setSelectedMarkerId(markerId);
    telemetry?.emit("web.comment.nav", { ws: state.ws, direction: "chip-to-marker" });
    requestAnimationFrame(() => {
      const el = document.querySelector(`[data-dm-marker-id="body-${markerId}"]`) as HTMLElement | null;
      // Optional CALL, not just optional access: this fires from a rAF, so a
      // host without layout (jsdom) throws into a callback nothing can catch
      // — an uncatchable error in a test run rather than a failed scroll.
      // Same feature-detect as conflict-panel.tsx and the mobile reader.
      el?.scrollIntoView?.({ block: "center" });
    });
  }

  /** WEB-011: marker→chip nav — a body marker in the document was clicked.
   *  Auto-expands the comments panel (the chip may be hidden behind the
   *  collapsed rail), flashes the matching chip, and moves focus + scroll to
   *  its number-badge button. */
  function handleMarkerClick(markerId: string): void {
    if (state.status !== "loaded") return;
    // 2026-07-07: a SUGGESTION chip click (PM surfaces route chip clicks here
    // via the NodeView's own listener — it stopPropagation()s, so the
    // container's delegated handleProseAreaClick never sees it) opens the
    // in-place Accept/Reject menu at the chip instead of yanking the user to
    // the comments panel. Comments keep the panel nav below.
    // Issue #652: only for a viewer who can DECIDE. Accept and reject are
    // `edit`-rated on the server (`marker_decide`), so below `edit` the
    // in-place menu would be two dead buttons; the click falls through to
    // the panel nav, where the chip says why it cannot be decided here.
    const clicked = state.markers.find((m) => m.id === markerId);
    if (clicked?.type === "suggestion" && !markerOpsPaused() && canEditByCapability) {
      const container = proseContainerRef.current;
      const chipEl = container?.querySelector<HTMLElement>(
        `.dm-marker-chip[data-marker-id="${CSS.escape(markerId)}"]`
      );
      if (container != null && chipEl != null) {
        const containerRect = container.getBoundingClientRect();
        const rect = chipEl.getBoundingClientRect();
        setSuggestionMenu({
          markerId,
          top: rect.bottom - containerRect.top + 6,
          left: Math.max(0, rect.left - containerRect.left),
        });
        return;
      }
    }
    telemetry?.emit("web.comment.nav", { ws: state.ws, direction: "marker-to-chip" });
    revealCommentChip(markerId);
  }

  /** Bring a comment's CHIP to the user: expand the comments panel (the chip
   *  may be hidden behind the collapsed rail), flash it, then scroll + focus
   *  its number-badge button.
   *
   *  Extracted from `handleMarkerClick` so the comment DEEP LINK
   *  (`&marker=<id>`) lands in exactly the same place a marker click does —
   *  two copies of this would drift, and "the deep link scrolls somewhere
   *  slightly different" is the kind of divergence nobody notices until a
   *  user reports it.
   *
   *  The `web.comment.nav{direction:"marker-to-chip"}` emit stays at the CALL
   *  SITE, not in here: a deep-link boot is not marker-to-chip navigation,
   *  and folding it in would inflate that metric with arrivals that never
   *  involved clicking a marker.
   *
   *  The chip number is resolved against `currentValidMarkers()` — the same
   *  offset-sorted list the aside renders — because the badge is addressed by
   *  its 1-based position (`data-dm-chip-nav-btn`), not by marker id. The rAF
   *  defers the query until React has committed the panel expansion; the
   *  flash clears itself one beat later (see the flashedMarkerId effect). */
  function revealCommentChip(markerId: string): void {
    expandCommentsPanel();
    setFlashedMarkerId(markerId);
    // The thread being revealed is also the one being looked at: its anchor
    // lights up in the prose and its chip reads as selected.
    setSelectedMarkerId(markerId);
    const openThreads = currentValidMarkers();
    const chipNumber = openThreads.findIndex((m) => m.id === markerId) + 1;
    // #406: the filter chips are a VIEW over the list, and navigation wins
    // over a view. A glyph click or a `&marker=` deep link that lands on a
    // thread the active filter hides ("Needs you" over someone else's
    // comment, "Questions" over a comment) would otherwise query for a badge
    // that is not in the DOM and do nothing. Drop the choice to "Open" —
    // every open thread is drawn there — before the rAF looks for the badge.
    // Chip numbers are addressed against the FULL open set, so the number
    // itself does not change with the filter.
    if (chipNumber > 0 && state.status === "loaded") {
      const visible = filterThreads(
        openThreads,
        effectiveThreadFilterRef.current,
        props.currentPrincipal ?? null,
        state.path,
        openThreads,
        { solo: props.soloWorkspace === true, canEdit: canEditByCapability }
      ).some((m) => m.id === markerId);
      if (!visible) chooseThreadFilter(state.ws, state.path, "open");
    }
    requestAnimationFrame(() => {
      const btn = document.querySelector(`[data-dm-chip-nav-btn="${chipNumber}"]`) as HTMLElement | null;
      btn?.scrollIntoView?.({ block: "center" });
      btn?.focus();
    });
  }

  /** Handler-scope twin of the render-scope `annotatingDisabled` predicate
   *  (same three gates — see its doc comment at the declaration site): the
   *  in-place suggestion menu must not OPEN in any window where the panel
   *  cards' own Accept/Reject would be withheld. */
  function markerOpsPaused(): boolean {
    // #1461 U5.2: dirtiness read live from the surface (`isDirtyNow`).
    return markerAdopt.editingLocked || suggestPosting || isDirtyNow();
  }

  /**
   * In-place suggestion decision (2026-07-07): clicking an adopted
   * suggestion's rendered del/ins (either surface — the CM6 rendered widgets
   * or the PM Editing/Suggesting projection both stamp
   * `data-dm-suggestion-id`) or a suggestion marker chip
   * (`data-marker-chip` + `data-marker-type="suggestion"`, PM surface only)
   * opens SuggestionActionMenu right at the click site, so accepting/
   * rejecting never requires the comments panel. One delegated listener on
   * the prose container covers every surface; any other click inside the
   * container dismisses the menu (clicks on the menu itself are excluded so
   * its own buttons can fire).
   */
  function handleProseAreaClick(e: ReactMouseEvent): void {
    const target = e.target as HTMLElement | null;
    if (target?.closest("[data-dm-suggestion-action-menu]") != null) return;
    const el =
      target?.closest<HTMLElement>(
        '[data-dm-suggestion-id], [data-marker-chip][data-marker-type="suggestion"]'
      ) ?? null;
    const container = proseContainerRef.current;
    if (
      el === null ||
      container === null ||
      state.status !== "loaded" ||
      markerOpsPaused() ||
      // Issue #652: no Accept/Reject menu below `edit` — see handleMarkerClick.
      !canEditByCapability
    ) {
      setSuggestionMenu(null);
      return;
    }
    const markerId = el.getAttribute("data-dm-suggestion-id") ?? el.getAttribute("data-marker-id") ?? "";
    const marker = state.markers.find((m) => m.id === markerId && m.type === "suggestion");
    if (marker === undefined) {
      setSuggestionMenu(null);
      return;
    }
    const containerRect = container.getBoundingClientRect();
    const rect = el.getBoundingClientRect();
    setSuggestionMenu({
      markerId,
      top: rect.bottom - containerRect.top + 6,
      left: Math.max(0, rect.left - containerRect.left),
    });
  }

  return {
    handleLoadContextCompare,
    handleSubmitComment,
    handleSubmitQuestion,
    handleSubmitSuggestion,
    handleReply,
    handleEditReply,
    handleWithdrawReply,
    handleAnswer,
    handleResolve,
    handleReopen,
    handleTrackQuestion,
    handleAssign,
    handleRemoveRequirement,
    handleAccept,
    handleReject,
    currentValidMarkers,
    handleChipActivate,
    handleMarkerClick,
    revealCommentChip,
    handleProseAreaClick,
  };
}
