import type { Editor as PmEditorInstance } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { Annotation, DocFormat } from "@draftmesh/contracts";
import { resolveSectionAnchor, slugForHeadingAtOffset } from "../../workspaces/section-anchor-resolve";
import { recoveryDownload, type EditRecovery } from "../../workspaces/edit-recovery";
import type { MarkerOpState } from "../../workspaces/marker-op-store";
import type { PmEditorHandle, PmEditorProps } from "../../editor/pm/pm-editor";
import { hydratePendingRangeFor, parseMarkdownToPm, type ParseResult, type PmBlockRange } from "../../editor/pm/md-to-pm";
import { hasPendingBlocks, pendingSourceSpanInPmRange, readOnlyDomSelectionRange } from "../../editor/pm/pm-hydrate";
import { splitResolved } from "../comments-filters";
import type { DocMode } from "../doc-mode-memory";

/**
 * LAYOUT-005: below this prose-container width, the "in-place" comment
 * viewmode degrades to "list" (a margin can't usefully coexist with a narrow
 * reading column). The ResizeObserver that measures the prose container and
 * derives `paneWideEnough` lives in THIS file (see the effect below that
 * sets it); `paneWideEnough` is then fed into `useCommentsView`'s opaque
 * `canInPlace: boolean` input, which itself has no ResizeObserver of its own
 * — the stored preference is untouched there, only the effective render
 * mode falls back.
 */
const NARROW_PANE_THRESHOLD_PX = 480;

/**
 * #406 P1: how long a thread resolved from its own chip in the comments panel
 * stays in the rendered list before it drops into the "Resolved (N)"
 * disclosure. Deliberately LONGER than `RESOLVE_UNDO_MS` (annotation-chip.tsx,
 * 5s): the chip retires its own "Resolved · Undo" strip first, so the list
 * never sheds a chip while its Undo is still on offer. Exported so a test can
 * advance the clock by exactly this much rather than hard-coding it twice.
 */
export const RESOLVE_GRACE_MS = 6000;

/**
 * Issue #206: how many history pages the sign-off badge may fetch on its own,
 * without the reader opening the Version history tab. See the auto-paging
 * effect for why the number is small and why the search stops rather than
 * guessing when it runs out.
 */
const MAX_AUTO_HISTORY_PAGES = 5;

/**
 * Issue #312: the document path's ANCESTOR folders, innermost last, each with
 * the folder path a reveal would target — `specs/api/retention.md` yields
 * `[{label:"specs", folderPath:"specs"}, {label:"api", folderPath:"specs/api"}]`.
 *
 * The prefixes are re-joined from the split segments so they take exactly the
 * shape buildDocTree gives folder nodes (and folderDisclosureKeys expects):
 * any divergence and the seeded disclosure keys match nothing. The filename is
 * deliberately excluded — it is not a folder, and it is the one segment that
 * stays plain text in the breadcrumb.
 */
function downloadRecovery(path: string, draft: EditRecovery): void {
  const file = recoveryDownload(path, draft);
  const url = URL.createObjectURL(new Blob([file.content], { type: file.mime }));
  const link = document.createElement("a");
  link.href = url;
  link.download = file.filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function docFolderCrumbs(path: string): { label: string; folderPath: string }[] {
  const segments = path.split("/").filter((s) => s.length > 0);
  const crumbs: { label: string; folderPath: string }[] = [];
  let accumulated = "";
  for (let i = 0; i < segments.length - 1; i++) {
    const segment = segments[i]!;
    accumulated = accumulated === "" ? segment : `${accumulated}/${segment}`;
    crumbs.push({ label: segment, folderPath: accumulated });
  }
  return crumbs;
}

/** Vertical offset (px) the read-mode selection menu is drawn above the
 *  selection's first line (mirrors selection-bubble.tsx's BUBBLE_OFFSET_PX). */
const READ_MENU_OFFSET_PX = 40;


// ---------------------------------------------------------------------------
// Save status label (exported for unit tests)
// ---------------------------------------------------------------------------

type SaveStatus = "idle" | "saving" | "saved" | "stale" | "failed";

// ---------------------------------------------------------------------------
// AT-64: suggest-flush submit <-> adopt serialization
// ---------------------------------------------------------------------------

/**
 * A pending waiter for one suggest-flush descriptor's adoption — see
 * `suggestAdoptWaitersRef`'s doc comment (near its declaration in
 * `DocumentView`) and `waitForSuggestAdopt` for the full AT-64 fix rationale.
 */
interface SuggestAdoptWaiter {
  versionId: string;
  /** The base the submit was actually POSTed against — see `waitForSuggestAdopt`'s match-or-newer predicate. */
  preSubmitBase: string;
  resolve: () => void;
  reject: (err: Error) => void;
}

/**
 * Bounded wait (ms) for a suggest submit's adoption to land — see
 * `waitForSuggestAdopt`. Mutable ONLY so tests can shrink it to make the
 * timeout branch deterministically reachable; production code never writes
 * this.
 */
export const suggestAdoptWaitTimeout = { ms: 10_000 };

/**
 * WEB-020 / Task 3.2: pure function mapping (dirty, save status) → the
 * user-facing status string for the always-on aria-live status indicator —
 * the sole save-feedback surface now that the manual Save button is gone.
 *
 * Priority order (checked top to bottom):
 *   1. "saving" → "Saving…"
 *   2. "stale"  → "Conflict" (Global Constraints: the ONLY status vocabulary
 *      is Saving…/Saved/Unsaved/conflict — never git terms, never the
 *      pre-rebuild "Catching up…" copy; edits are preserved while the latest
 *      is pulled)
 *   3. "failed" → "Save failed"
 *   4. dirty    → "Edited" (an automatic save follows within a minute)
 *   5. "saved"  → "Saved"
 *   6. otherwise → "" (idle & clean & never-saved — neutral blank)
 *
 * The CM6 rebuild has exactly one document buffer (no separate rich/code
 * surface), so the pre-rebuild `richDirty` parameter (unflushed DOM typing
 * not yet reflected in `dirty`) no longer applies — every keystroke is
 * reflected in `dirty` synchronously via CM's updateListener.
 */
export function saveStatusLabel(dirty: boolean, status: SaveStatus): string {
  if (status === "saving") return "Saving…";
  // Task 3.2: the stale/reconcile state reads "Conflict" — never git
  // vocabulary, never the old "Catching up…" copy. The edits are preserved
  // while the latest is pulled.
  if (status === "stale") return "Conflict";
  if (status === "failed") return "Save failed";
  if (dirty) return "Edited";
  if (status === "saved") return "Saved";
  return "";
}

/**
 * SEARCH Phase B: decide whether a pending command-palette offset may be
 * revealed against the currently-rendered document, and clamp it.
 *
 * Extracted pure (and exported) because every clause here is a correctness
 * guard that jsdom cannot exercise: CM6 reports zero geometry there, so a
 * mounted test can only prove "did not crash", never "revealed the right
 * place". Each clause, in order:
 *
 *  - not loaded / wrong path / wrong ws — a relative path can collide across
 *    workspaces, so `ws` is checked too (the same guard the pendingFragment
 *    path needed; see document-view-deep-link-guard.test.tsx).
 *  - seed not mounted for THIS doc — the read store flips to "loaded" a render
 *    before the seed effect mounts the new EditorSurface; revealing on that
 *    stub render silently no-ops.
 *  - offset out of range — load-bearing, not defensive: CM6's scrollIntoView
 *    THROWS on a position past the document end, from inside a
 *    requestAnimationFrame where React cannot catch it. A document that shrank
 *    between the search and the open lands here.
 *
 * The three outcomes are distinct on purpose. "wait" leaves the pending offset
 * in place for a later render; "drop" clears it WITHOUT revealing, so an
 * unusable offset cannot sit around and fire against the next document that
 * happens to match.
 */
export type PendingOffsetDecision =
  | { action: "wait" }
  | { action: "drop" }
  | { action: "reveal"; offset: number };

export function resolvePendingOffsetReveal(
  pending: { ws: string; path: string; offset: number } | null,
  doc: { status: string; ws?: string; path?: string; content?: string },
  seed: { key: string } | null
): PendingOffsetDecision {
  if (pending === null) return { action: "wait" };
  if (doc.status !== "loaded") return { action: "wait" };
  if (doc.path !== pending.path || doc.ws !== pending.ws) return { action: "wait" };
  if (seed === null || seed.key !== `${doc.ws}::${doc.path}`) return { action: "wait" };
  const content = doc.content ?? "";
  if (!Number.isInteger(pending.offset) || pending.offset < 0) return { action: "drop" };
  if (pending.offset > content.length) return { action: "drop" };
  return { action: "reveal", offset: pending.offset };
}

/**
 * Comment deep-link (`?openWs=&doc=&marker=`): the sibling of
 * `resolvePendingOffsetReveal` above, deciding whether a pending marker
 * reveal can fire yet. Same three outcomes, same gates, plus one of its own.
 *
 * The shared gates (doc loaded · right ws AND path · seed mounted for THIS
 * doc) are load-bearing for the identical reasons documented on
 * `resolvePendingOffsetReveal` — read that comment first. The one added gate:
 *
 *  - marker id not present among the CURRENTLY VALID markers → not revealable
 *    by chip number. This is the common case, not an edge: a link outlives
 *    the comment it points at. It splits in two, because the honest message
 *    differs and the chip list alone cannot tell them apart:
 *
 *      "unanchored" — the marker is still IN the document (`doc.markers`)
 *        but was filtered out of the chip list as orphaned: its anchor text
 *        changed, so it has no position to scroll to. It is NOT gone — it
 *        renders in the panel's own "Orphaned comments" section, with a
 *        working Resolve. Reporting it as missing would put a notice reading
 *        "no longer in this document" directly above the comment itself.
 *
 *      "drop" — the marker is genuinely absent (resolved, rejected, deleted).
 *
 *    Both are deliberately terminal rather than "wait", so a stale id cannot
 *    sit armed and fire against whatever document is opened next.
 *
 * `markers` MUST be the caller's chip-numbering list (`currentValidMarkers()`
 * — non-header-only, non-orphaned-unless-suggestion, sorted ascending by
 * `spliceByteOffset`), because the reveal that follows addresses chips by
 * their 1-based position in exactly that list. `doc.markers` is the UNFILTERED
 * set, and is only ever used to tell the two non-reveal outcomes apart.
 *
 * DUPLICATE IDS ARE LEGAL — marker ids come from document bytes any editor
 * can write, so two annotations can carry the same id. Resolving against the
 * already-offset-sorted list makes "first match" mean "earliest in the
 * document", which is well-defined rather than dependent on parse order.
 */
export type PendingMarkerDecision =
  | { action: "wait" }
  | { action: "drop" }
  | { action: "unanchored" }
  | { action: "header" }
  | { action: "ask" }
  /** #406: the thread is RESOLVED, so it is out of the chip list and lives
   *  under the panel's "Resolved (N)" disclosure. Distinct from "drop": the
   *  comment is demonstrably here, and saying "no longer in this document"
   *  over a link someone shared to a concluded discussion is the same lie the
   *  "unanchored" arm exists to prevent. */
  | { action: "resolved"; markerId: string }
  /** The marker is present in the chip-numbering list: scroll to it and open
   *  its chip. The terminal success arm — every other arm above is a reason
   *  the reveal could not happen. */
  | { action: "reveal"; markerId: string };

export function resolvePendingMarkerReveal(
  pending: { ws: string; path: string; markerId: string } | null,
  doc: {
    status: string;
    ws?: string;
    path?: string;
    markers?: readonly { id: string; type?: string; status?: string; orphaned?: boolean }[];
  },
  markers: readonly { id: string }[],
  seed: { key: string } | null
): PendingMarkerDecision {
  if (pending === null) return { action: "wait" };
  if (doc.status !== "loaded") return { action: "wait" };
  if (doc.path !== pending.path || doc.ws !== pending.ws) return { action: "wait" };
  if (seed === null || seed.key !== `${doc.ws}::${doc.path}`) return { action: "wait" };
  // First match in the caller-supplied (offset-sorted) order — see above.
  const found = markers.find((m) => m.id === pending.markerId);
  if (found !== undefined) return { action: "reveal", markerId: pending.markerId };
  // Not chip-revealable — and there are THREE ways that happens, not two.
  // `currentValidMarkers()` filters on two independent predicates, so asking
  // only "is it still in the document?" would tell a reader that a sign-off is
  // "listed under Orphaned comments", where it does not appear. The header-only
  // test is delegated to isHeaderOnlyMarker rather than restated here, so the
  // two filters cannot drift apart.
  const present = (doc.markers ?? []).find((m) => m.id === pending.markerId);
  if (present === undefined) return { action: "drop" };
  // Both sign-off types are header-only as far as CHIPS are concerned, but
  // since #333 they no longer render in the same place, so one predicate can no
  // longer answer for both. An OPEN ask renders in the Comments panel and
  // nowhere else — routing it to "header" would point the reader at a toolbar
  // that has not shown asks since the ask moved, leaving the linked marker on
  // screen in exactly zero regions. A resolved ask keeps "header": it renders
  // nowhere itself, and the decision that answered it is the honest
  // destination.
  if (present.type === "approval_request" && present.status !== "resolved") {
    return { action: "ask" };
  }
  if (isHeaderOnlyMarker(present)) return { action: "header" };
  // Resolved BEFORE unanchored: a resolved thread left the chip list because
  // it is finished, not because its anchor is gone, and the unanchored copy
  // ("listed under Orphaned comments") would send the reader to a section that
  // does not hold it. An orphaned AND resolved thread is rendered by the
  // orphaned section, which is why that copy stays the fallback.
  if (present.status === "resolved" && present.orphaned !== true) {
    return { action: "resolved", markerId: pending.markerId };
  }
  return { action: "unanchored" };
}

/**
 * Pure function: whether the suggest-flush drain's retained queue may
 * auto-resume for a given `MarkerOpStore` status, independent of the other
 * (dirty-buffer / editingLocked) gate conditions. Only "idle" and
 * "succeeded" are positively safe — every other status must hold:
 *
 *   - "posting": another op is actually inflight; resuming now would let the
 *     store's own inflight-dedup silently fold our submit into that op's
 *     promise (see the resume effect's own doc comment for the full
 *     mechanism).
 *   - "failed" / "stale": these are SETTLED failures, not transient ones —
 *     the op is done retrying on its own and is now sitting there for the
 *     user, owned by its failure banner's explicit Retry. Treating a settled
 *     failure as "safe to resume" self-drives a cascade: each failed/stale
 *     transition re-fires this gate, which resumes the next retained
 *     descriptor against the same base, which can fail/412 again, re-firing
 *     the gate again — silently emptying the retained queue one telemetered
 *     failure at a time, with no user action in between. It also displaces
 *     the failed op's own banner (and, for a descriptor whose marks a
 *     mid-drain adoption already wiped, that banner's Retry may be the ONLY
 *     way back). Recovery must go through the explicit banner-retry path,
 *     which drives status back to "succeeded" and lets THIS gate resume.
 */
export function canAutoResumeSuggestDrain(status: MarkerOpState["status"]): boolean {
  return status === "idle" || status === "succeeded";
}

/**
 * Issue #451: how long a type-over may sit without a keystroke before it is
 * saved (PmEditor's `suggestIdleFlushMs` → pm-suggest-regions.ts's idle
 * trigger). Before this a type-over only saved when the caret left it or the
 * editor blurred, so one typed and abandoned by closing the tab was lost.
 */
export const SUGGEST_IDLE_FLUSH_MS = 1500;

/** #498: PmEditor's two suggest-flush props, built once per flush controller (see `pmSuggestPropsFor`). */
type PmSuggestProps = Required<Pick<PmEditorProps, "onSuggestFlush" | "suggestGuard">>;

/** #498: suggest mode with no flush controller — the flush drops and the guard reports nothing pending, exactly as the old `suggestController?.…` lambdas did. */
const NULL_PM_SUGGEST_PROPS: PmSuggestProps = {
  onSuggestFlush: () => {},
  suggestGuard: { hasUnsnapshotPending: () => false },
};

/**
 * Phase 2b: true for either PM-backed mode — "edit" (STORY-007) or
 * "suggest" (the flip this story makes). Both mount PmEditor over the CM6
 * stack (which stays mounted-but-hidden underneath); every gate that used to
 * read `mode === "edit"` because PM was edit-mode-only now reads this
 * instead, so Suggesting gets the exact same hidden-CM6/geometry-suppression
 * treatment Editing already had.
 */
const isPmEditableMode = (m: DocMode): boolean => m === "edit" || m === "suggest";
/**
 * #1460 U4 (spec D5): whether the ProseMirror surface is the live surface — a
 * markdown document in any mode but Code (View, Suggest and Edit are modes of
 * ONE mounted PM view). Never true for html, json, gref, script or opaque docs:
 * they have no projection, and keep the CodeMirror (or their own) surface.
 * `isPmEditableMode` is the narrower "PM writes the buffer" half: the serialize
 * banner, the switch block and the flush-and-adopt on leaving for Code.
 */
const isPmMountedFor = (format: DocFormat, m: DocMode): boolean => format === "markdown" && m !== "code";
const isScriptFormat = (format: DocFormat): boolean => format === "python" || format === "shell" || format === "css" || format === "javascript";

/**
 * Markers that belong to the header sign-off strip and NOWHERE else — neither
 * chip, margin, count, nor orphaned section (ApprovalControls reads
 * state.markers directly for both).
 *
 * One predicate, two call sites (chip numbering and the comments panel), and
 * they must agree: numbering derived from a different set than what renders is
 * how a chip ends up pointing at the wrong marker. It is also why this is not
 * two hand-written `!== "approval"` literals — the second sign-off type was
 * added to exactly one of them the first time.
 *
 * `approval_request` in particular MUST be here: annotation-chip gates its
 * affordances on explicit type lists, so a request would render as an inert
 * chip with no actions at all.
 */
// Structurally typed (`{ type?: string }`, not `Annotation`) so
// resolvePendingMarkerReveal — whose `doc` param is a minimal shape, not the
// full store state — can share this one predicate instead of restating it.
// DELIBERATE, not an oversight: tightening this back to `Annotation` forces
// that helper to re-declare `approval || approval_request` locally, and the two
// copies then drift. If the rule changes, it must change in exactly one place.
function isHeaderOnlyMarker(m: { type?: string }): boolean {
  return m.type === "approval" || m.type === "approval_request";
}

/**
 * #501: the comments panel's marker sets, as one pure derivation of the
 * loaded `markers` array so DocumentView can memoize it on that array. The
 * loaded render's comments explain each set; this only moves where they are
 * computed, not what they contain.
 */
function derivePanelMarkerSets(markers: Annotation[]) {
  const commentPanelMarkers = markers.filter((m) => !isHeaderOnlyMarker(m));
  const threadSplit = splitResolved(commentPanelMarkers);
  const validMarkers = threadSplit.open.slice().sort((a, b) => a.spliceByteOffset - b.spliceByteOffset);
  const orphanedMarkers = commentPanelMarkers.filter((m) => m.orphaned === true && m.type !== "suggestion");
  return { commentPanelMarkers, threadSplit, validMarkers, orphanedMarkers };
}

// Section deep-link: shared fragment decoding for the in-doc `#fragment` link
// (LINK-NAV) and the cross-doc `pendingFragment` reveal — both resolve the
// decoded slug through resolveSectionAnchor (#1460 U4: never a DOM id lookup;
// PM headings carry none).
function decodeFragment(f: string): string {
  try {
    return decodeURIComponent(f);
  } catch {
    return f;
  }
}

// ATX headings allow 0-3 leading spaces before the `#` (CommonMark). The
// resolver's `start` (see section-anchor-resolve.ts's `findHeadings`) is the
// heading's LINE start — which includes that indent — while a heading block's
// own start sits at the `#` itself (after the indent is consumed). So an indented heading's own sourcepos start is up to 3 chars
// AHEAD of `offset`, never equal to it.
const MAX_ATX_HEADING_INDENT = 3;

/** Issue #47 review fix (blocking finding): round-trip-VERIFIED slug for the
 *  heading whose own start (a parse block start or a Lezer block start —
 *  both sit at the `#`, up to `MAX_ATX_HEADING_INDENT` past the line start)
 *  is `from`. `slugForHeadingAtOffset` alone is NOT safe here: its
 *  at-or-before fallback silently names the PRECEDING heading whenever the
 *  clicked block is a heading to the renderer/Lezer but not to contracts'
 *  `findHeadings` line scanner (reproduced: an empty `#` heading, and a
 *  heading after a ```-inside-~~~ fence-toggle desync — both minted the
 *  previous section's slug with a success outcome). So the mint only stands
 *  when the CONSUME side resolves the slug back to a section starting within
 *  the indent window of `from` — the same round-trip rule doc-headings.ts
 *  applies to the guest-link picker, for the same over-exposure reason.
 *  Returns null when the heading cannot be honestly named. */
function verifiedHeadingSlug(source: string, from: number): string | null {
  const slug = slugForHeadingAtOffset(source, from);
  if (slug === null || slug === "") return null;
  const resolved = resolveSectionAnchor(source, { kind: "heading", slug, quote: null });
  if (resolved.status !== "resolved") return null;
  // `resolved.start` is the heading's LINE start; `from` is at the `#`.
  if (resolved.start > from || from - resolved.start > MAX_ATX_HEADING_INDENT) return null;
  return slug;
}

/** Issue #160 (consume side, PM surface): map a resolved section offset to the
 *  index of the top-level block containing it. `ParseResult.blocks` is 1:1
 *  index-aligned with the projected doc's top-level children (md-to-pm.ts),
 *  so this index addresses the PM child whose DOM node the reveal scrolls to
 *  — PM headings render with no `id` and no `data-sourcepos` (deliberately:
 *  stamped offsets on live-editable nodes go stale between serializations, see
 *  #47), so the reveal cannot query the DOM for a heading.
 *
 *  Containment (`from <= offset < to`) is checked FIRST so a mid-block offset
 *  (a search-palette text hit) names its own block; the indent window is the
 *  ATX indent rule as `verifiedHeadingSlug` above — an indented ATX heading's
 *  block start sits up to `MAX_ATX_HEADING_INDENT` chars AHEAD of the
 *  resolver's line-start offset, which containment alone would miss. Falls
 *  back to the nearest preceding block; null only when `offset` precedes every
 *  block (or there are none). */
export function findPmBlockIndexAtOffset(blocks: readonly PmBlockRange[], offset: number): number | null {
  let indentWindow: number | null = null;
  let preceding: number | null = null;
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b === undefined) continue;
    if (b.from <= offset && offset < b.to) return i;
    if (b.from >= offset && b.from - offset <= MAX_ATX_HEADING_INDENT && indentWindow === null) {
      indentWindow = i;
    }
    if (b.to <= offset) preceding = i;
  }
  return indentWindow ?? preceding;
}

/** Issue #160 (adversarial-verify fix): translate a PARSE-TIME block index
 *  into the LIVE doc's child index. `ParseResult.blocks` is index-aligned
 *  with the parse's own doc; the live doc can have drifted — an Enter-split
 *  in Editing mode inserts an empty paragraph that serializes back to the
 *  SAME bytes (pm-serialize's skip rule emits nothing for it), so re-parsing
 *  the serialized content can never expose the shift and a raw `child(blockIndex)`
 *  silently addresses the wrong node. pm-serialize.ts refuses to assume
 *  top-level index alignment for exactly this reason (its LCS alignment) —
 *  so the reveal must not assume it either.
 *
 *  The match is nth-occurrence node EQUALITY (`.eq()`, same-schema docs):
 *  find which occurrence of the target node the parse index names among the
 *  parse doc's equal children, then pick the same occurrence in the live doc
 *  — so duplicate headings stay individually addressable, and inserted or
 *  removed siblings can't shift the answer. Null when the live doc no longer
 *  contains that occurrence (the target itself was edited) — the caller
 *  degrades to no reveal rather than revealing a wrong block. */
export function livePmChildIndexForBlock(parseDoc: PMNode, liveDoc: PMNode, blockIndex: number): number | null {
  if (blockIndex < 0 || blockIndex >= parseDoc.childCount) return null;
  const target = parseDoc.child(blockIndex);
  let ordinal = 0;
  for (let i = 0; i < blockIndex; i++) {
    if (parseDoc.child(i).eq(target)) ordinal++;
  }
  let seen = 0;
  for (let i = 0; i < liveDoc.childCount; i++) {
    if (liveDoc.child(i).eq(target)) {
      if (seen === ordinal) return i;
      seen++;
    }
  }
  return null;
}

/** #1460 U4 (spec D11): the parse the PM anchor and reveal helpers read.
 *  An EDITABLE view is whole-document (the input guard projects everything on
 *  its first pointer, touch or key press), so it gets `parseMarkdownToPm` as
 *  before. A READ-ONLY view gets the editor's own baseline, which stays
 *  partial while a large document hydrates: this never hydrates (some callers
 *  run during render). Event-time callers project the blocks they need first
 *  (`hydratePmSelectionBlocks`, `hydratePendingRangeFor`). Every pending
 *  block in it is an opaque range with the full parse's from/to, so
 *  `findPmBlockIndexAtOffset` holds on it; a selection touching one is
 *  refused as unmappable by the callers. */
export function currentPmParseFor(
  editor: PmEditorInstance,
  handle: Pick<PmEditorHandle, "getParse"> | null | undefined,
  source: string
): ParseResult {
  if (!editor.view.editable && handle != null) {
    const baseline = handle.getParse();
    if (baseline.source === source && baseline.doc.type.schema === editor.schema && hasPendingBlocks(baseline)) {
      return baseline;
    }
  }
  return parseMarkdownToPm(source, editor.schema);
}

/** True when a READ-ONLY PM view's range `[from, to]` still touches a pending
 *  block: the render-time anchor checks refuse it rather than hydrate. */
function pmRangeTouchesPending(editor: PmEditorInstance, from: number, to: number): boolean {
  return !editor.view.editable && pendingSourceSpanInPmRange(editor.state.doc, from, to) !== null;
}

/** #1460 U4 (spec D11): hydrate the still-pending blocks a READ-ONLY PM
 *  view's live selection touches (its DOM selection, which the state may
 *  trail), so the anchor helpers that read it next see projected text. A
 *  no-op in an editable view, which the input guard keeps whole-document.
 *  Event-time only — it dispatches, so never call it during render. */
export function hydratePmSelectionBlocks(editor: PmEditorInstance | null | undefined, source: string): void {
  if (editor == null || editor.isDestroyed || editor.view.editable) return;
  const range = readOnlyDomSelectionRange(editor.view) ?? editor.state.selection;
  const span = pendingSourceSpanInPmRange(editor.state.doc, range.from, range.to);
  if (span !== null) hydratePendingRangeFor(editor.schema, source, span.from, span.to);
}

export {
  NARROW_PANE_THRESHOLD_PX,
  MAX_AUTO_HISTORY_PAGES,
  downloadRecovery,
  docFolderCrumbs,
  READ_MENU_OFFSET_PX,
  NULL_PM_SUGGEST_PROPS,
  isPmEditableMode,
  isPmMountedFor,
  isScriptFormat,
  isHeaderOnlyMarker,
  derivePanelMarkerSets,
  decodeFragment,
  MAX_ATX_HEADING_INDENT,
  verifiedHeadingSlug,
  pmRangeTouchesPending,
};
export type { SuggestAdoptWaiter, PmSuggestProps };
