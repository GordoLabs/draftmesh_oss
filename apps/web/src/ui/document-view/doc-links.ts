import type { RefObject } from "react";
import type { Editor as PmEditorInstance } from "@tiptap/core";
import type { EditorView } from "@codemirror/view";
import { docFormatForPath } from "@draftmesh/contracts";
import type { Telemetry } from "../../connection/telemetry";
import type { DocReadState } from "../../workspaces/doc-read-store";
import type { SaveTrigger } from "../../workspaces/doc-save-store";
import { resolveSectionAnchor } from "../../workspaces/section-anchor-resolve";
import { buildDeepLinkHref } from "../../workspaces/deep-link-param";
import { enclosingHeadingSlug } from "../../workspaces/doc-headings";
import { docString } from "../../editor/editor-state";
import type { PmEditorHandle } from "../../editor/pm/pm-editor";
import { pmPositionToSourceOffset, pmReprojectedBlockIndex } from "../../editor/pm/pm-suggest-payload";
import { classifyHref, parseInternalTarget } from "../doc-links";
import { decodeFragment, hydratePmSelectionBlocks, verifiedHeadingSlug } from "./helpers";
import type { pmAnchorReaders } from "./pm-anchor-readers";
import type { useRevealNotices } from "./use-deep-link-reveal";
import type { useDeepLinkInbox } from "./use-deep-link-inbox";

/**
 * The deep-link copy and in-app link navigation handlers of
 * `DocumentView`, moved verbatim (#1407 Phase 3) into a factory called on
 * every render at the position the group held and destructured to the same
 * names. Never memoized: each render gets fresh closures over that render's
 * values, exactly as the declarations had. `saveCurrent` and `revealSection`
 * are the component's own, passed by reference.
 */
export function docLinkHandlers({
  pmMounted,
  pmAnchorSurfaceActive,
  readyPmEditor,
  pmRef,
  currentPmParse,
  pmAnchorInputs,
  state,
  proseContainerRef,
  telemetry,
  viewRef,
  docText,
  setCopyLinkTarget,
  setCopyLinkFallbackUrl,
  setCopyLinkMessage,
  props,
  saveCurrent,
  setPendingFragment,
  revealSection,
}: {
  pmMounted: boolean;
  pmAnchorSurfaceActive: boolean;
  readyPmEditor: PmEditorInstance | null;
  pmRef: RefObject<PmEditorHandle | null>;
  currentPmParse: ReturnType<typeof pmAnchorReaders>["currentPmParse"];
  pmAnchorInputs: ReturnType<typeof pmAnchorReaders>["pmAnchorInputs"];
  state: DocReadState;
  proseContainerRef: RefObject<HTMLDivElement | null>;
  telemetry: Telemetry | undefined;
  viewRef: RefObject<EditorView | null>;
  docText: () => string | null;
  setCopyLinkTarget: ReturnType<typeof useRevealNotices>["setCopyLinkTarget"];
  setCopyLinkFallbackUrl: ReturnType<typeof useRevealNotices>["setCopyLinkFallbackUrl"];
  setCopyLinkMessage: ReturnType<typeof useRevealNotices>["setCopyLinkMessage"];
  props: { onNavigateDoc?: (ws: string, path: string) => void };
  saveCurrent: (trigger: SaveTrigger) => void;
  setPendingFragment: ReturnType<typeof useDeepLinkInbox>["setPendingFragment"];
  revealSection: (offset: number) => void;
}) {
  /** Issue #47: selection → enclosing-section target. PM headings render
   *  with NO `data-sourcepos` and no `id` (stamped offsets on live nodes go
   *  stale), so the selection start is mapped through PM itself: `posAtDOM` →
   *  `pmPositionToSourceOffset` (the same mapping the suggest-flush path
   *  trusts), handing back an absolute offset into the parse SOURCE for
   *  `enclosingHeadingSlug`. #1460 U4: View is on PM too, so this is the one
   *  derivation. Returns null when no section can be resolved honestly — the
   *  caller then falls back to a whole-document link rather than ever
   *  emitting a slug that might be wrong. */
  function sectionTargetForSelection(
    sel: Selection
  ): { offset: number; source: string } | null {
    if (sel.rangeCount === 0) return null;
    const range = sel.getRangeAt(0);
    // #1460 U4: the read menu (the only caller) shows over the PM surface
    // alone; Code's raw buffer has no section to name.
    if (!pmMounted) return null;
    if (!pmAnchorSurfaceActive || readyPmEditor === null) return null;
    // #1460 U4 (spec D11): event-time, so project the selection's pending
    // blocks first; then parse first (#1451 U1b): see currentPmAnchorResult.
    hydratePmSelectionBlocks(readyPmEditor, pmRef.current?.getParse().source ?? "");
    const parse = currentPmParse(readyPmEditor);
    let pmPos: number;
    try {
      pmPos = readyPmEditor.view.posAtDOM(range.startContainer, range.startOffset);
    } catch {
      return null;
    }
    if (pmPos < 0) return null;
    // #605: Editing goes through the same alignment as the comment anchor —
    // an unaligned live doc falls back to a whole-document link rather than
    // naming a section the selection isn't in.
    const inputs = pmAnchorInputs(readyPmEditor, pmPos, pmPos, parse);
    if (inputs === null) return null;
    const mapped = pmPositionToSourceOffset(inputs.doc, inputs.from, parse);
    if (mapped !== null) return { offset: mapped.offset, source: parse.source };
    // #1455: no position inside an arm-3 (`reprojected`) block maps, so its
    // enclosing heading is resolved from the block's own start offset (a
    // heading block's start is that heading's own start).
    const reprojected = pmReprojectedBlockIndex(inputs.doc, inputs.from, parse);
    const block = reprojected === null ? undefined : parse.blocks[reprojected];
    if (block === undefined) return null;
    return { offset: block.from, source: parse.source };
  }

  /** "Copy link to section" activated from the ReadSelectionMenu. Derives the
   *  section slug per surface via `sectionTargetForSelection` above — view
   *  mode mints from the heading's own start through `slugForHeadingAtOffset`
   *  (exact-match path), Suggesting mode from the selection's source offset
   *  through `enclosingHeadingSlug` (the walk-back that respects the #117
   *  unslug-able-heading floor). Builds a shareable URL via the shared
   *  `buildDeepLinkHref` (the same builder the boot reader/resolver consume
   *  side uses), and copies it — mirroring form-reply-dialog.tsx's
   *  clipboard-write-then-fallback pattern. Confirmation/fallback state lives
   *  independently of the selection (copyLinkMessage/copyLinkFallbackUrl
   *  above), not inside the transient popup, so it survives the Selection
   *  collapsing when focus moves.
   *
   *  If no section can be derived honestly, falls back to a whole-document
   *  link (`section: null`) rather than ever emitting a slug that might be
   *  wrong. */
  function handleCopySectionLink(): void {
    // Checked before the container/selection guard below so a telemetry-worthy
    // guard exit always has `state.ws` to attribute to — with no doc loaded
    // there's no workspace to report against, so this branch stays silent.
    if (state.status !== "loaded") return;

    const sel = typeof window !== "undefined" ? window.getSelection() : null;
    if (sel == null || sel.rangeCount === 0 || (!pmMounted && proseContainerRef.current == null)) {
      // The click never produced a shareable link — emit so it never
      // vanishes silently (mirrors the clipboard-failure "fallback" outcome
      // below). The container-null arm preserves the pre-#47 contract: a
      // click with no prose container copies NOTHING rather than a
      // fragment-less link with a success outcome. (Off the PM surface — a
      // non-markdown doc's raw view — there is no section to name, so the
      // link below is the whole document.)
      telemetry?.emit("web.deeplink.copy", { ws: state.ws, outcome: "fallback", target: "section" });
      return;
    }

    const target = sectionTargetForSelection(sel);
    // enclosingHeadingSlug is built from doc-headings' round-trip-verified
    // boundary scan: a wrong section link is worse than the whole-document
    // fallback (`section: null`).
    const section = target === null ? null : enclosingHeadingSlug(target.source, target.offset);

    const base = window.location.origin + window.location.pathname;
    const href = buildDeepLinkHref(base, { ws: state.ws, docPath: state.path, section });

    copyDeepLink(href, "section", state.ws);
  }

  /** Issue #47: the heading-hover 🔗 affordance (pm-block-affordances.ts).
   *  `from` is the heading BLOCK's own start offset in the source — handed straight to `slugForHeadingAtOffset`, whose
   *  at-or-before fallback also absorbs the ≤3-char ATX indent skew between
   *  a Lezer node start and the scanner's line start. Unlike the
   *  selection-popup path there is no whole-document fallback here: the
   *  button is attached to ONE specific heading, so if that heading cannot
   *  be named on the wire (an unslug-able, e.g. image-only, title — see
   *  doc-headings.ts) copying a whole-document link would be exactly the
   *  "copies a link to the whole document" lie this issue exists to kill.
   *  Emit the fallback outcome and copy nothing instead. */
  function handleCopyHeadingLink(from: number): void {
    if (state.status !== "loaded") return;
    const view = viewRef.current;
    // #1460 U4: on the PM surface the 🔗's offset is in the content the
    // projection stands for (#1461 U5.2: `docText()`); otherwise the CM buffer
    // is the source the widget's offsets refer to — `state.content` only
    // equals it until the first buffer-divergence (dirty code edit, adoption
    // in flight).
    const source =
      pmRef.current?.editor != null
        ? (docText() ?? state.content)
        : view !== null
          ? docString(view)
          : state.content;
    // Round-trip-VERIFIED mint (review fix, blocking finding): the raw
    // slugForHeadingAtOffset fallback can name the PRECEDING heading when
    // Lezer (which decided this block gets the button) and contracts'
    // findHeadings disagree — see verifiedHeadingSlug's doc comment. An
    // unnameable heading (empty/image-only title, or such a divergence)
    // refuses to copy, VISIBLY: a silent no-op reads as a broken button, and
    // a whole-document link would be exactly the "copies a link to the whole
    // document" lie this issue exists to kill. (An empty github-slugger slug
    // is a real heading — see doc-headings.ts — but it cannot ride a URL
    // fragment, so it is unnameable HERE, not invalid in general.)
    const section = verifiedHeadingSlug(source, from);
    if (section === null) {
      setCopyLinkTarget("heading");
      setCopyLinkFallbackUrl(null);
      setCopyLinkMessage("This heading can't be linked to directly");
      telemetry?.emit("web.deeplink.copy", { ws: state.ws, outcome: "fallback", target: "heading" });
      return;
    }
    const base = window.location.origin + window.location.pathname;
    const href = buildDeepLinkHref(base, { ws: state.ws, docPath: state.path, section });
    copyDeepLink(href, "heading", state.ws);
  }

  /** Write a minted deep link to the clipboard and drive the shared
   *  confirmation / manual-copy-fallback state. Extracted so "Copy link to
   *  section", the heading-hover 🔗, and "Copy link to comment" cannot drift
   *  in their failure handling — the fallback path is the one users only hit
   *  when the clipboard is denied, i.e. exactly the path nobody exercises by
   *  hand.
   *
   *  `ws` is passed in rather than read off `state` so the caller's own
   *  `state.status === "loaded"` narrowing carries through. */
  function copyDeepLink(href: string, target: "section" | "comment" | "heading", ws: string): void {
    setCopyLinkMessage(null);
    setCopyLinkFallbackUrl(null);
    setCopyLinkTarget(target);

    void (async () => {
      try {
        await navigator.clipboard.writeText(href);
        setCopyLinkMessage(target === "comment" ? "Comment link copied" : "Section link copied");
        setCopyLinkFallbackUrl(null);
        telemetry?.emit("web.deeplink.copy", { ws, outcome: "success", target });
      } catch {
        // Clipboard API unavailable or denied — surface the URL for manual
        // copy rather than failing silently (mirrors form-reply-dialog.tsx's
        // fallback, adapted: there's no textarea here to .select(), so the
        // fallback field itself is the copy target).
        setCopyLinkMessage(null);
        setCopyLinkFallbackUrl(href);
        telemetry?.emit("web.deeplink.copy", { ws, outcome: "fallback", target });
      }
    })();
  }

  /** Produce side of the comment deep link: mint
   *  `?openWs=&doc=&marker=<id>` for one annotation and copy it.
   *
   *  Deliberately `section: null` — a comment link addresses the COMMENT, and
   *  adding the enclosing heading's fragment would arm the section pipeline
   *  as well, which the consume side then has to arbitrate (marker wins; see
   *  `stashRevealTarget` in connection-screens.tsx). Minting only what we
   *  mean keeps that arbitration a defensive guard rather than a live code
   *  path.
   *
   *  NOTE the marker id is NEVER telemetered — `copyDeepLink` tags only ws /
   *  outcome / target (web.deeplink.copy's schema forbids marker ids). */
  function handleCopyCommentLink(markerId: string): void {
    if (state.status !== "loaded") return;
    const base = window.location.origin + window.location.pathname;
    const href = buildDeepLinkHref(base, {
      ws: state.ws,
      docPath: state.path,
      section: null,
      marker: markerId,
    });
    copyDeepLink(href, "comment", state.ws);
  }

  /** Open a document of this app in-app: unsaved edits flushed first, the
   *  fragment scrolled to once the target renders — markdown targets only,
   *  as for the frame bridge above (an .html/.json target can only report a
   *  false "section no longer exists"). */
  function navigateToDoc(navWs: string, navPath: string, fragment?: string): void {
    if (props.onNavigateDoc == null) return;
    saveCurrent("navigate");
    props.onNavigateDoc(navWs, navPath);
    setPendingFragment(
      fragment != null && fragment !== "" && docFormatForPath(navPath) === "markdown"
        ? { ws: navWs, path: navPath, fragment }
        : null
    );
  }

  /**
   * Issue #883: follow `href` — the modifier-free core of a link activation,
   * the PM surface's link activation (PmEditor's `onFollowLink`). Returns true when it handled
   * the link (the caller then suppresses the browser default):
   *   - `#fragment` → scroll in place;
   *   - external http(s) / protocol-relative → a NEW tab, never this one
   *     (G1 — the DraftMesh tab stays on the document). `mailto:` and other
   *     schemes are left to the browser;
   *   - a same-origin deep link into THIS workspace → in-app (G5); one into
   *     another workspace opens a new tab, whose boot validates it;
   *   - an internal document path (incl. an autolinked `/path`) → in-app.
   */
  /** LINK-NAV, #1460 U4 (S5): an in-doc `#fragment` link. PM headings carry
   *  no id (deliberately — see revealSection), so the fragment is resolved as
   *  a section slug against the surface's own source and revealed through
   *  `revealSection`, exactly as a cross-doc `pendingFragment` lands. An
   *  unresolvable fragment scrolls nowhere. */
  function revealFragmentInPlace(fragment: string): void {
    const view = viewRef.current;
    const source =
      pmRef.current?.editor != null
        ? (docText() ?? "")
        : view !== null
          ? docString(view)
          : state.status === "loaded"
            ? state.content
            : "";
    const resolution = resolveSectionAnchor(source, { kind: "heading", slug: decodeFragment(fragment), quote: null });
    if (resolution.status === "unresolved") return;
    revealSection(resolution.start);
  }

  function followLink(href: string): boolean {
    if (state.status !== "loaded") return false;
    // In-doc `#fragment` link: no navigation involved — the target heading is
    // already mounted in the current prose container, so scroll immediately
    // rather than round-tripping through the cross-doc pendingFragment state.
    const trimmed = href.trim();
    if (trimmed.startsWith("#") && trimmed.length > 1) {
      revealFragmentInPlace(trimmed.slice(1));
      return true;
    }
    const classified = classifyHref(trimmed);
    const openInNewTab = (): boolean => {
      if (!/^(https?:)?\/\//i.test(trimmed)) return false;
      window.open(trimmed, "_blank", "noopener,noreferrer");
      return true;
    };
    if (classified.kind === "external") return openInNewTab();
    if (classified.kind === "internal-deeplink") {
      if (classified.ws !== state.ws || props.onNavigateDoc == null) return openInNewTab();
      navigateToDoc(classified.ws, classified.path, classified.fragment);
      return true;
    }
    const target = parseInternalTarget(state.path, href);
    if (target === null || props.onNavigateDoc == null) return false;
    navigateToDoc(state.ws, target.path, target.fragment);
    return true;
  }

  return {
    handleCopySectionLink,
    handleCopyHeadingLink,
    handleCopyCommentLink,
    navigateToDoc,
    followLink,
  };
}
