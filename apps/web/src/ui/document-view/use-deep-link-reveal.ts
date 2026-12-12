import { useCallback, useEffect, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import { EditorView } from "@codemirror/view";
import type { Editor as PmEditorInstance } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { headingDisplayTextAtOffset, type Annotation } from "@draftmesh/contracts";
import type { DocReadState } from "../../workspaces/doc-read-store";
import { resolveSectionAnchor } from "../../workspaces/section-anchor-resolve";
import { PM_REPROJECT_META, type PmEditorHandle } from "../../editor/pm/pm-editor";
import { hydratePendingRangeFor } from "../../editor/pm/md-to-pm";
import { clearPmSectionHighlight, setPmSectionHighlight } from "../../editor/pm/pm-section-highlight";
import { consumeNewDocFocus, type NewDocFocus } from "../new-doc-arrival";
import type { DocMode } from "../doc-mode-memory";
import {
  resolvePendingOffsetReveal,
  resolvePendingMarkerReveal,
  decodeFragment,
  MAX_ATX_HEADING_INDENT,
  findPmBlockIndexAtOffset,
  livePmChildIndexForBlock,
  currentPmParseFor,
} from "./helpers";

/**
 * The reveal notices of `DocumentView` (the section highlight timer, the
 * section announcement, the section and comment not-found notices and the
 * copy-link confirmation), moved verbatim (#1407 Phase 3). Called at the
 * position the group held, so its auto-clear effects keep their order.
 */
export function useRevealNotices() {
  // Section deep-link (resolve → reveal): the transient PM highlight's removal
  // timer (1200ms) — mirrors the flashedMarkerId chip-flash timing/cleanup
  // convention above.
  const sectionHighlightTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // sr-only aria-live announcement naming the revealed section, for users who
  // don't visually track the scroll + highlight cue.
  const [sectionAnnouncement, setSectionAnnouncement] = useState<string | null>(null);
  // Non-blocking "section not found" notice — set when a deep-link fragment
  // no longer resolves against the current document (renamed/deleted
  // heading). Never blocks rendering; the doc still opens at the top.
  const [sectionNotFound, setSectionNotFound] = useState(false);
  // Comment deep-link's counterpart to sectionNotFound. A SEPARATE state
  // rather than a reuse of sectionNotFound: that notice says "a section that
  // no longer exists", which is simply untrue here — telling someone their
  // heading vanished when their comment did is worse than saying nothing.
  //
  // It carries a VARIANT rather than a boolean because the two ways a comment
  // link can fail to land need different sentences:
  //   "missing"    — the comment is gone (resolved/rejected/deleted).
  //   "unanchored" — the comment is still here and visible in the panel's
  //                  "Orphaned comments" section; only its anchor moved. A
  //                  "no longer in this document" notice would sit directly
  //                  above the comment it claims is missing.
  //   "header"     — the id names a sign-off (approval / approval_request),
  //                  which renders in the document HEADER and never as a chip.
  //                  It is neither missing nor orphaned; pointing the reader at
  //                  "Orphaned comments" would send them to a section it is not
  //                  in. Only reachable from a hand-edited URL — the copy-link
  //                  button exists on chips only — but the classification has
  //                  to be honest either way.
  //   "ask"        — the id names an OPEN sign-off request, which renders in
  //                  the Comments panel (#333). The panel is expanded first,
  //                  exactly as for "unanchored".
  //   "resolved"   — the id names a thread that has since been resolved. It
  //                  is out of the list and the counts, so the panel is
  //                  expanded AND the "Resolved" disclosure is opened, and the
  //                  notice says where it went (#406).
  const [markerNotice, setMarkerNotice] = useState<
    "missing" | "unanchored" | "header" | "ask" | "resolved" | null
  >(null);

  useEffect(() => {
    return () => {
      if (sectionHighlightTimeoutRef.current !== null) clearTimeout(sectionHighlightTimeoutRef.current);
    };
  }, []);

  useEffect(() => {
    if (!sectionNotFound) return;
    const t = setTimeout(() => setSectionNotFound(false), 6000);
    return () => clearTimeout(t);
  }, [sectionNotFound]);

  // Same 6s auto-clear as sectionNotFound above.
  useEffect(() => {
    if (markerNotice === null) return;
    const t = setTimeout(() => setMarkerNotice(null), 6000);
    return () => clearTimeout(t);
  }, [markerNotice]);

  // Clear the announcement text a beat after it's set so re-navigating to the
  // SAME section (unchanged text, aria-atomic) still triggers a fresh
  // announcement rather than a silent no-op — mirrors flashedMarkerId's
  // set-then-clear-after-timeout convention above.
  useEffect(() => {
    if (sectionAnnouncement === null) return;
    const t = setTimeout(() => setSectionAnnouncement(null), 1200);
    return () => clearTimeout(t);
  }, [sectionAnnouncement]);

  // "Copy link to section" (produce side): confirmation + manual-copy
  // fallback state, deliberately independent of `readSelPos`/the live
  // Selection — that state collapses the instant focus moves into a
  // fallback field, which would unmount a status rendered inside
  // ReadSelectionMenu before the user could act on it. Modeled on
  // sectionAnnouncement/sectionNotFound above: plain state, own
  // auto-clear effect, rendered as a sibling of the prose area rather than
  // inside the transient selection popup.
  const [copyLinkMessage, setCopyLinkMessage] = useState<string | null>(null);
  const [copyLinkFallbackUrl, setCopyLinkFallbackUrl] = useState<string | null>(null);
  // Which link shape the confirmation/fallback currently describes. Carried
  // as state rather than derived, because the fallback field's accessible
  // name is the ONLY thing telling a screen-reader user what they're about to
  // copy — labelling a comment link "Section link" would be actively wrong,
  // and both shapes share this one field.
  const [copyLinkTarget, setCopyLinkTarget] = useState<
    "section" | "comment" | "heading" | "document"
  >("section");
  // #1700 (spec D2): a section jump refused because Compare and combine is
  // standing in for the document. Same 6s auto-clear as sectionNotFound.
  const [revealRefused, setRevealRefused] = useState(false);
  useEffect(() => {
    if (!revealRefused) return;
    const t = setTimeout(() => setRevealRefused(false), 6000);
    return () => clearTimeout(t);
  }, [revealRefused]);

  useEffect(() => {
    if (copyLinkMessage === null) return;
    const t = setTimeout(() => setCopyLinkMessage(null), 3000);
    return () => clearTimeout(t);
  }, [copyLinkMessage]);

  return {
    sectionHighlightTimeoutRef,
    sectionAnnouncement,
    setSectionAnnouncement,
    sectionNotFound,
    setSectionNotFound,
    markerNotice,
    setMarkerNotice,
    copyLinkMessage,
    setCopyLinkMessage,
    copyLinkFallbackUrl,
    setCopyLinkFallbackUrl,
    copyLinkTarget,
    setCopyLinkTarget,
    revealRefused,
    setRevealRefused,
  };
}

/** The read-only stand-in hiding the live surface, if any (#1700): the history
 *  preview, the stale "View latest" overlay, or Compare and combine. */
export type LiveSurfaceStandIn = "preview" | "latest" | "combine";

/**
 * The deep-link reveal of `DocumentView` (`revealSection`, the pending
 * fragment, offset and marker consume effects, and the new-document arrival
 * focus), moved verbatim (#1407 Phase 3). Called at the position the group
 * held, below the PM-readiness block, so its effects keep their order.
 * `revealSection` keeps its `[]` deps and so its first render's `docText`.
 * `currentValidMarkers` and `revealCommentChip` arrive as thunks over the
 * component's later declarations. `pmRef` and `viewRef` cross as ref objects.
 *
 * #1700: callers reveal through the returned `requestReveal`, never
 * `revealSection` directly. `liveSurfaceStandIn` and `leaveStandIn` are thunks
 * for the same reason `currentValidMarkers` is: the stale overlays are derived
 * below this hook's call site.
 */
export function useDeepLinkReveal({
  pmRef,
  viewRef,
  docText,
  sectionHighlightTimeoutRef,
  setSectionAnnouncement,
  pendingFragment,
  setPendingFragment,
  pendingOffset,
  setPendingOffset,
  pendingMarker,
  setPendingMarker,
  state,
  seed,
  mode,
  pmMounted,
  readyPmEditor,
  setSectionNotFound,
  setMarkerNotice,
  currentValidMarkers,
  revealCommentChip,
  expandCommentsPanel,
  setResolvedOpen,
  liveSurfaceStandIn,
  leaveStandIn,
  setRevealRefused,
}: {
  pmRef: RefObject<PmEditorHandle | null>;
  viewRef: RefObject<EditorView | null>;
  docText: () => string | null;
  sectionHighlightTimeoutRef: RefObject<ReturnType<typeof setTimeout> | null>;
  setSectionAnnouncement: Dispatch<SetStateAction<string | null>>;
  pendingFragment: { ws: string; path: string; fragment: string } | null;
  setPendingFragment: Dispatch<SetStateAction<{ ws: string; path: string; fragment: string } | null>>;
  pendingOffset: { ws: string; path: string; offset: number } | null;
  setPendingOffset: Dispatch<SetStateAction<{ ws: string; path: string; offset: number } | null>>;
  pendingMarker: { ws: string; path: string; markerId: string } | null;
  setPendingMarker: Dispatch<SetStateAction<{ ws: string; path: string; markerId: string } | null>>;
  state: DocReadState;
  seed: { key: string; content: string; mountId: number } | null;
  mode: DocMode;
  pmMounted: boolean;
  readyPmEditor: PmEditorInstance | null;
  setSectionNotFound: Dispatch<SetStateAction<boolean>>;
  setMarkerNotice: Dispatch<
    SetStateAction<"missing" | "unanchored" | "header" | "ask" | "resolved" | null>
  >;
  currentValidMarkers: () => Annotation[];
  revealCommentChip: (markerId: string) => void;
  expandCommentsPanel: () => void;
  setResolvedOpen: Dispatch<SetStateAction<boolean>>;
  liveSurfaceStandIn: () => LiveSurfaceStandIn | null;
  leaveStandIn: () => void;
  setRevealRefused: Dispatch<SetStateAction<boolean>>;
}) {
  /** Section deep-link: reveal (scroll + center) a RESOLVED source offset,
   *  then cue it — the resolveSectionAnchor-gated counterpart of an in-doc
   *  fragment link. Never called for an unresolved fragment (see the
   *  pendingFragment consume effect below, which decides resolved vs
   *  unresolved before calling this). On the PM surface a heading target is
   *  flashed, focused and announced; in Code (and for a non-markdown doc's
   *  raw buffer) the CM6 view is scrolled to the offset, with no cue — the raw
   *  buffer has no heading element to light. */
  const revealSection = useCallback((offset: number): void => {
    // Issue #160: when a PM mode (Editing/Suggesting) is active, the visible
    // surface is the Tiptap projection (#1461 U5.5: no CM6 view is mounted
    // then), and PM headings carry no id/data-sourcepos
    // for either DOM lookup to find (deliberate — see #47's produce-side fix:
    // stamped offsets on live-editable nodes go stale). Reveal through PM
    // instead: source offset → parse-time block index → the LIVE doc's child
    // (matched by node equality, never by raw index — see
    // livePmChildIndexForBlock) → that child's own DOM node. PmEditor being
    // mounted at all implies a PM mode (it unmounts whenever `mode` leaves
    // both — see the render below), so the ref IS the branch condition; no
    // `mode` read keeps this callback's identity stable. The same
    // fresh-parse-per-call pattern as currentPmAnchorResult, over the current
    // content (`docText()`, #1461 U5.2) — reveal frequency is a click, not a
    // keystroke.
    const pmHandle = pmRef.current;
    if (pmHandle != null) {
      // Mounted but not live (a fresh mount publishes `{ editor: null }`
      // before its instance is ready): drop the reveal — there is no other
      // surface to scroll.
      const pmEditor = pmHandle.editor;
      if (pmEditor == null || pmEditor.isDestroyed) return;
      // #1460 U4 (spec D11): project only the TARGET block. A pending range's
      // from/to are the full parse's, so the lookup holds before hydration;
      // the hydration then swaps that block in the editor and the baseline
      // in lock-step, and the parse is re-read. The command palette's text
      // hits reach here too (pendingOffset), so a find hit is projected.
      // Known edge: the browser's own find (Ctrl/Cmd-F) over a pending atom
      // matches its RAW source text (markers hidden), until an idle slice
      // projects it.
      // #1461 U5.2: a read-only view reveals against its projection baseline
      // (where its pending blocks live; equal to `docText()` while untouched,
      // which a non-editable view stays unless Edit touched it before); an
      // editable one, or one Edit touched, against the current content.
      const revealSource =
        !pmEditor.view.editable && !pmHandle.isEdited() ? pmHandle.getParse().source : (docText() ?? "");
      const before = currentPmParseFor(pmEditor, pmHandle, revealSource);
      const blockIndex = findPmBlockIndexAtOffset(before.blocks, offset);
      if (blockIndex === null) return;
      const target = before.blocks[blockIndex];
      if (target?.pending === true) hydratePendingRangeFor(pmEditor.schema, revealSource, target.from, target.from);
      const parse = currentPmParseFor(pmEditor, pmHandle, revealSource);
      const liveDoc = pmEditor.state.doc;
      const liveIndex = livePmChildIndexForBlock(parse.doc, liveDoc, blockIndex);
      // Degrade to no reveal when the target no longer exists in the live
      // doc (it was edited since the projection) — honest, matching the CM6
      // branch's "element not found ⇒ no highlight" posture.
      if (liveIndex === null) return;
      let pos = 0;
      for (let i = 0; i < liveIndex; i++) pos += liveDoc.child(i).nodeSize;
      const node = liveDoc.child(liveIndex);
      const dom = pmEditor.view.nodeDOM(pos);
      if (dom instanceof HTMLElement && typeof dom.scrollIntoView === "function") {
        dom.scrollIntoView({ behavior: "smooth", block: "center" });
      }
      // Highlight/focus/announce are HEADING-ONLY: a
      // mid-paragraph search hit gets the scroll — the load-bearing part —
      // and no cue, because there is no heading to name and inventing one
      // would announce the wrong section (see the pendingOffset consume
      // effect below).
      //
      // Issue #180 amendment: a HEADING can itself degrade to an opaqueBlock
      // island (md-to-pm can't losslessly convert its inline content — an
      // autolink, a reference link), and the produce side happily mints links
      // to it: verifiedHeadingSlug round-trips through contracts' line
      // scanner, which knows nothing of PM convertibility. So an opaqueBlock
      // whose block range starts at the revealed offset still gets the cue
      // when contracts' SAME scan says a heading starts there — with the
      // announcement derived from the SOURCE heading line, never from
      // node.textContent (which would put the island's "Edit in code view"
      // chrome into the aria-live region). A mid-paragraph hit inside an
      // opaque block fails both guards and keeps today's scroll-only outcome.
      let announceText: string | null = null;
      if (node.type.name === "heading") {
        announceText = node.textContent.trim() || "Section";
      } else if (node.type.name === "opaqueBlock") {
        // `offset` is a heading LINE start when it came from the fragment
        // resolver; the block's own `from` sits at the `#`, up to the ATX
        // indent past it — the ATX self-match window.
        const range = parse.blocks[blockIndex];
        if (range !== undefined && range.from >= offset && range.from - offset <= MAX_ATX_HEADING_INDENT) {
          // DISPLAY text, not slug text (issue #230). contracts' scan keeps
          // HTML comment spans in the slug text on purpose — moving a shipped
          // slug is the one thing it may not do — and a heading carrying a
          // glued comment (plain note, or an `@draftmesh` envelope) is exactly
          // the kind that degrades to an island, so speaking the raw bytes
          // through aria-live would read a marker's author and comment text
          // aloud. `headingDisplayTextAtOffset` removes every comment span at
          // the source, which is where the stripping used to live locally.
          // "" is a real heading text (image-only title, or a line that is
          // nothing but a marker) — cue with the generic fallback rather than
          // dropping it.
          const headingText = headingDisplayTextAtOffset(parse.source, offset);
          if (headingText !== null) {
            announceText = headingText.trim() || "Section";
          }
        }
      }
      if (announceText === null) return;
      // The cue must be PM-NATIVE (adversarial-verify blocker): a direct
      // class/tabindex stamp on a node inside the managed contenteditable is
      // a foreign mutation PM's DOM observer reverts by re-rendering the
      // node, and persistent DOM focus on an inner element desyncs PM's
      // hasFocus()/selection tracking (suggest-capture reads
      // view.state.selection on beforeinput). So: a node DECORATION for the
      // visual flash, and the editor's own focus command — caret at the
      // section start — for the keyboard/AT landing; the aria-live
      // announcement names the section.
      if (sectionHighlightTimeoutRef.current !== null) clearTimeout(sectionHighlightTimeoutRef.current);
      setPmSectionHighlight(pmEditor.view, pos, pos + node.nodeSize);
      sectionHighlightTimeoutRef.current = setTimeout(() => {
        sectionHighlightTimeoutRef.current = null;
        if (!pmEditor.isDestroyed) clearPmSectionHighlight(pmEditor.view);
      }, 1200);
      if (node.type.name === "opaqueBlock") {
        // Issue #180: an island is a selectable leaf atom — `pos + 1` sits at
        // a block BOUNDARY, where TextSelection is malformed (prosemirror-
        // state warns, the caret is invisible, and the next keystroke in
        // Editing splices a stray paragraph). NodeSelection is the
        // well-formed landing for an atom; the bare focus() call then puts
        // DOM focus on the surface without disturbing that selection.
        pmEditor.commands.setNodeSelection(pos);
        pmEditor.commands.focus(null, { scrollIntoView: false });
      } else {
        pmEditor.commands.focus(pos + 1, { scrollIntoView: false });
      }
      // Issue #179: on a read-only PM surface (today: Read mode,
      // editingLocked, or suggestPosting; never a stand-in, which
      // `requestReveal` leaves or refuses first, #1700; #179's motivating case —
      // a read-only grant sitting sticky in Suggesting — lands when doc-level
      // read-only reaches canModify) the focus command above moves only
      // editor.state.selection:
      // prosemirror-view's focus() skips DOM focus when not editable, and
      // selectionToDOM's editorOwnsSelection guard keeps the DOM caret out
      // too. Land DOM focus on the contenteditable ROOT instead — the exact
      // element PM's own focus() targets when editable, made focusable by the
      // readOnly-synced tabindex in pm-editor.tsx — never on an inner node
      // (#160's review history: inner stamps get reverted, durable inner
      // focus desyncs hasFocus()/selection tracking under suggest-capture).
      if (!pmEditor.isEditable) {
        pmEditor.view.dom.focus({ preventScroll: true });
      }
      setSectionAnnouncement(announceText);
      return;
    }

    // #1460 U4: the CM6 view is the visible surface only in Code (and for a
    // non-markdown doc's raw buffer), where there is no heading DOM to light.
    const view = viewRef.current;
    if (view != null) {
      view.dispatch({ effects: EditorView.scrollIntoView(offset, { y: "center" }) });
    }
  }, []);

  // #1700 (spec specs/section-reveal-behind-stand-ins-design.md): the live
  // surface is mounted but `hidden` while a read-only stand-in is on screen,
  // and a reveal run against it then focuses and highlights an element under
  // `display: none`: nothing visible, and an announcement naming a section
  // the reader cannot see. So every reveal comes through this gate.
  //   - preview / View latest: pure views, nothing to lose. Leave, hold the
  //     offset, and reveal once the commit that removes `hidden` has landed.
  //   - Compare and combine: holds the reader's per-conflict choices, which
  //     closing would discard. Refuse, and say so in the comparison.
  const standInRef = useRef(liveSurfaceStandIn);
  standInRef.current = liveSurfaceStandIn;
  const leaveStandInRef = useRef(leaveStandIn);
  leaveStandInRef.current = leaveStandIn;
  const docKeyRef = useRef<string | null>(null);
  docKeyRef.current = seed?.key ?? null;
  const [heldReveal, setHeldReveal] = useState<{ offset: number; docKey: string | null } | null>(null);
  const requestReveal = useCallback(
    (offset: number): void => {
      const standIn = standInRef.current();
      if (standIn === null) {
        revealSection(offset);
        return;
      }
      if (standIn === "combine") {
        setRevealRefused(true);
        return;
      }
      leaveStandInRef.current();
      setHeldReveal({ offset, docKey: docKeyRef.current });
    },
    [revealSection, setRevealRefused]
  );
  // The leave and the hold are one batched update, so by the time this effect
  // sees the held offset the stand-in is gone and the wrapper visible. If it
  // somehow is not (another stand-in opened in the same commit, or the
  // document changed), drop the reveal rather than fire it at a hidden or a
  // different surface.
  useEffect(() => {
    if (heldReveal === null) return;
    setHeldReveal(null);
    if (standInRef.current() !== null || heldReveal.docKey !== docKeyRef.current) return;
    const { offset } = heldReveal;
    requestAnimationFrame(() => revealSection(offset));
  }, [heldReveal, revealSection]);

  // LINK-NAV: scroll to a heading fragment after the target doc loads. Gated
  // on `seed` (not just `state`) — after a cross-doc navigation the doc-read
  // store flips to "loaded" for the new path a render BEFORE the seed effect
  // commits a fresh EditorSurface mount for it (the "loaded" render is a
  // one-tick stub div with no `proseContainerRef` attached — see the
  // `seed === null` early-return in the "loaded" case below). Consuming
  // pendingFragment on that stub render would query a container that isn't
  // mounted yet and silently drop the scroll. Waiting for `seed.key` to match
  // defers consumption to the render that actually mounts the new document's
  // prose container.
  useEffect(() => {
    if (pendingFragment === null) return;
    if (state.status !== "loaded") return;
    if (state.path !== pendingFragment.path) return;
    // A relative path can collide across workspaces — only reveal when the
    // pending fragment actually targets the CURRENTLY-open workspace's doc.
    if (state.ws !== pendingFragment.ws) return;
    if (seed === null || seed.key !== `${state.ws}::${state.path}`) return;
    // Resolution runs BEFORE the PM-readiness hold below (issue #160): an
    // unresolvable fragment needs no editor at all, so its "section not
    // found" notice must not wait on one.
    const slug = decodeFragment(pendingFragment.fragment);
    const resolution = resolveSectionAnchor(state.content, { kind: "heading", slug, quote: null });
    if (resolution.status === "unresolved") {
      setPendingFragment(null);
      setSectionNotFound(true);
      return;
    }
    // Issue #160: in a PM mode (a sticky remembered Editing/Suggesting) the
    // reveal must go through the live PM editor (see revealSection). PmEditor
    // becomes ready a commit AFTER the seed mounts (`immediatelyRender:
    // false`), so consuming on the seed render would find no surface and
    // silently drop the scroll — leave the fragment
    // pending instead; this effect re-fires when readyPmEditor arrives (or
    // when the user switches to a non-PM mode). `pmRef` is checked too, as a
    // backstop: consuming while the mounted handle is still editor-less would
    // hand revealSection a handle it drops. (#1460 U4: edit↔suggest no longer
    // remounts, so the old remount window this guarded is gone.)
    if (pmMounted && (readyPmEditor === null || pmRef.current?.editor == null)) return;
    setPendingFragment(null);
    setSectionNotFound(false);
    const { start } = resolution;
    requestAnimationFrame(() => requestReveal(start));
  }, [pendingFragment, state, seed, requestReveal, pmMounted, readyPmEditor]);

  // SEARCH Phase B: the same consume shape for a raw source offset (a command-
  // palette text hit). Gating and clamping live in resolvePendingOffsetReveal
  // above, which is pure so those guards are testable without CM6 geometry.
  //
  // Reuses revealSection, which scrolls to the offset and cues it only when a
  // heading starts there. A text match usually lands mid-paragraph — so those
  // hits get the scroll (the load-bearing part) and no highlight. That is the
  // honest outcome: there is no heading to name, and inventing one would
  // announce the wrong section.
  useEffect(() => {
    const decision = resolvePendingOffsetReveal(pendingOffset, state, seed);
    if (decision.action === "wait") return;
    // Issue #160: same PM-readiness hold as the pendingFragment consume
    // above — checked AFTER the pure gating (a "drop" decision still clears
    // below) but BEFORE consumption, so a reveal-worthy offset waits for the
    // PM editor rather than firing at no surface. Same pmRef
    // backstop as above.
    if (
      decision.action === "reveal" &&
      pmMounted &&
      (readyPmEditor === null || pmRef.current?.editor == null)
    ) {
      return;
    }
    setPendingOffset(null);
    if (decision.action === "drop") return;
    const { offset } = decision;
    requestAnimationFrame(() => requestReveal(offset));
  }, [pendingOffset, state, seed, requestReveal, mode, readyPmEditor]);

  // Comment deep-link: the third member of the same family, revealing an
  // ANNOTATION rather than a position. Gating lives in the pure
  // `resolvePendingMarkerReveal` above; the reveal itself is
  // `revealCommentChip`, shared verbatim with marker→chip navigation so a
  // deep-link landing and an in-document marker click put the user in exactly
  // the same place.
  //
  // `currentValidMarkers()` is deliberately re-read here rather than closed
  // over: it is the same offset-sorted list the aside renders and numbers
  // chips from, so resolving against it guarantees the chip number the reveal
  // then queries for actually exists on screen.
  useEffect(() => {
    const decision = resolvePendingMarkerReveal(pendingMarker, state, currentValidMarkers(), seed);
    if (decision.action === "wait") return;
    // Cleared BEFORE the reveal (mirroring setPendingFragment(null) above) so
    // the effect cannot re-fire on the re-render its own state changes cause.
    setPendingMarker(null);
    if (decision.action === "drop") {
      // The comment is gone (resolved/deleted). Non-blocking, exactly like
      // the section-not-found notice: the document stays open at the top.
      setMarkerNotice("missing");
      return;
    }
    if (decision.action === "header") {
      // A sign-off, which lives in the document header — already on screen, and
      // NOT in the comments panel. Deliberately no expandCommentsPanel(): the
      // panel cannot contain this marker, so opening it would point the reader
      // away from the thing they linked to.
      setMarkerNotice("header");
      return;
    }
    if (decision.action === "ask") {
      // An open sign-off request, which since #333 renders with the comments.
      // Expand the panel for the same reason "unanchored" does: the link did
      // its job, and the thing it names is in a region that may be closed.
      expandCommentsPanel();
      setMarkerNotice("ask");
      return;
    }
    if (decision.action === "resolved") {
      // Finished, not gone. Expand the panel AND open the disclosure it now
      // lives under — a notice pointing at a shut disclosure would be one
      // click short of doing its job.
      expandCommentsPanel();
      setResolvedOpen(true);
      setMarkerNotice("resolved");
      return;
    }
    if (decision.action === "unanchored") {
      // The comment IS still here, just unplaceable. Expand the panel so the
      // "Orphaned comments" section holding it is actually on screen — the
      // link did its job, it simply can't scroll to a position that no longer
      // exists.
      expandCommentsPanel();
      setMarkerNotice("unanchored");
      return;
    }
    setMarkerNotice(null);
    revealCommentChip(decision.markerId);
  }, [pendingMarker, state, seed]); // eslint-disable-line react-hooks/exhaustive-deps

  // storage#90: a document the user just created takes the caret on arrival —
  // spec §4's "the user's next keystroke goes into their document". Nothing
  // else in the app focuses an editor on open, so without this the create
  // flow leaves focus on <body> and costs the user another click.
  //
  // "After the seed heading" is the END of the document: the seed is exactly
  // one heading (or one JSON/HTML skeleton), so both surfaces are focused at
  // their end rather than by walking to a heading node — the simpler reading,
  // and the only one that stays correct for all three seeds.
  //
  // Gated on `seed` for the same reason the fragment consume above is: the
  // read store flips to "loaded" a render BEFORE the surface for that path is
  // mounted. The ref survives a cancelled frame so a re-render between the
  // consume and the frame can never swallow the one signal there is.
  const newDocFocusRef = useRef<NewDocFocus | null>(null);
  useEffect(() => {
    if (state.status !== "loaded") return;
    if (seed === null || seed.key !== `${state.ws}::${state.path}`) return;
    // Only the two writable surfaces — a caret in a read-only rendered view
    // would be a lie about what the next keystroke does.
    if (mode !== "edit" && mode !== "code") return;
    newDocFocusRef.current ??= consumeNewDocFocus(state.ws, state.path);
    if (newDocFocusRef.current === null) return;
    const id = requestAnimationFrame(() => {
      const focusTarget = newDocFocusRef.current;
      newDocFocusRef.current = null;
      if (mode === "edit") {
        const editor = pmRef.current?.editor;
        if (editor !== null && editor !== undefined && !editor.isDestroyed) {
          if (focusTarget === "title") {
            editor.commands.focus(1);
            return;
          }
          // storage#605: "cursor in the body", not at the end of the title.
          // The markdown seed is one heading, so the end of the document is
          // the end of that heading; append an empty paragraph and put the
          // caret in it. A trailing empty paragraph serializes to the same
          // bytes, so the adopt round-trip is a no-op and the new document
          // stays clean (no PUT, no "Unsaved changes"). Kept out of undo
          // history so ⌘Z cannot "undo" the arrival.
          const view = editor.view;
          const { doc, schema } = view.state;
          const last = doc.lastChild;
          const paragraph = schema.nodes["paragraph"];
          if (last !== null && last.type.name === "heading" && paragraph !== undefined) {
            const size = doc.content.size;
            const tr = view.state.tr.insert(size, paragraph.create());
            tr.setSelection(TextSelection.create(tr.doc, size + 1));
            tr.setMeta("addToHistory", false);
            // #1461 U5.3: not a user edit (it serializes to the same bytes),
            // so it neither dirties the surface nor arms an autosave.
            tr.setMeta(PM_REPROJECT_META, true);
            view.dispatch(tr);
            view.focus();
          } else {
            editor.commands.focus("end");
          }
        }
        return;
      }
      const view = viewRef.current;
      if (view === null) return;
      view.focus();
      view.dispatch({ selection: { anchor: view.state.doc.length } });
    });
    return () => cancelAnimationFrame(id);
  }, [state, seed, mode]);

  return { requestReveal };
}
