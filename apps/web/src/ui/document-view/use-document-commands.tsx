import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import type { Capability } from "@draftmesh/contracts";
import type { Telemetry } from "../../connection/telemetry";
import { bucketDocCount } from "../../connection/telemetry";
import { buildDeepLinkHref } from "../../workspaces/deep-link-param";
import type { DocReadState } from "../../workspaces/doc-read-store";
import type { DocHistoryStore } from "../../workspaces/doc-history-store";
import { DOC_EXPORT_FORMATS } from "../../workspaces/doc-export";
import type { DocExportFormat } from "../../workspaces/doc-export";
import { askSignoffAvailable as askSignoffAvailableFor } from "../../workspaces/doc-owner-gates";
import type { AccessPillLabel } from "../../workspaces/access-summary";
import { CheckIcon, CodeIcon, DownloadIcon } from "../doc-header-icons";
import type { DocModeOption } from "../doc-mode-menu";
import type { DocMode } from "../doc-mode-memory";
import type { DocOverflowItem, DocOverflowRadioRow } from "../doc-overflow-menu";
import {
  DOCUMENT_SHORTCUTS,
  formatShortcut,
  type DocumentCommand,
  type DocumentCommandId,
  type DocumentCommandRegistration,
} from "../document-commands";
import type { HeaderSignoffState } from "../header-signoff-state";
import { BotIcon, ClockIcon, LinkIcon } from "../icons";
import {
  clampInspectorTab,
  rememberInspectorTab,
  type InspectorTab,
  type InspectorTabSpec,
} from "../inspector";
import type { NavTrailItem } from "../nav-stack";
import type { HeaderFitReport, HeaderLevel, HeaderMeasurement } from "../pane-fit";
import { COMMAND_FIELD_SEP, COMMAND_RECORD_SEP, EXPORT_ROW_LABELS } from "./banners";
import type { useDocExport } from "./use-doc-export";
import { useHeaderFit } from "./use-header-fit";
import type { useHtmlFrameBridge } from "./use-html-frame-bridge";

/**
 * The header command model of `DocumentView`, moved verbatim (#1407 Phase 3):
 * the inspector tabs, the verbs, the gated command set and its registration,
 * the overflow dismissal, the header fit and the overflow menu's rows, with
 * the ask-composer nonce whose zeroing effect lives here. Called at the
 * position the group held in the component, so its effects keep their place
 * in the effect order. `headerRunnersRef` and `headerCommandSpecsRef` stay
 * latest-refs assigned during render.
 */
export function useDocumentCommands({
  docSupportsMarkers,
  canEditByCapability,
  inspectorTab,
  inspectorOpen,
  setInspectorTab,
  state,
  previewContent,
  approvedPreviewOpen,
  setPreviewContent,
  approvalCeiling,
  headerMarkdownModes,
  telemetry,
  headerCommentCount,
  openInspector,
  headerWs,
  headerPath,
  docHistoryStore,
  setInspectorOpen,
  expandCommentsPanel,
  setCopyLinkMessage,
  setCopyLinkFallbackUrl,
  setCopyLinkTarget,
  switchMode,
  runExport,
  setFormReplyOpen,
  setOpenReviewNonce,
  modeSuggestAvailable,
  modeEditAvailable,
  exportAvailable,
  handoffAvailable,
  headerReviewLabel,
  props,
  headerTitle,
  mode,
  formReplyOpen,
  exportError,
  pendingJsonWrite,
  setOverflowOpen,
  headerModeCount,
  headerAccessLabel,
  headerSignoff,
  overflowOpen,
  docRegionRef,
  proseContainerRef,
  captureFloatingAnchors,
  headerModeOptionList,
  exportDisabled,
  exportBusy,
  signoffRecordEffective,
  setIncludeSignoffRecord,
  pmSwitchBlocked,
  pmSwitchBlockedTitle,
}: {
  docSupportsMarkers: boolean;
  canEditByCapability: boolean;
  inspectorTab: InspectorTab;
  inspectorOpen: boolean;
  setInspectorTab: Dispatch<SetStateAction<InspectorTab>>;
  state: DocReadState;
  previewContent: string | null;
  approvedPreviewOpen: boolean;
  setPreviewContent: Dispatch<SetStateAction<string | null>>;
  approvalCeiling: Capability | null;
  headerMarkdownModes: boolean;
  telemetry: Telemetry | undefined;
  headerCommentCount: number;
  openInspector: (tab: InspectorTab) => void;
  headerWs: string | null;
  headerPath: string | null;
  docHistoryStore: DocHistoryStore;
  setInspectorOpen: Dispatch<SetStateAction<boolean>>;
  expandCommentsPanel: () => void;
  setCopyLinkMessage: Dispatch<SetStateAction<string | null>>;
  setCopyLinkFallbackUrl: Dispatch<SetStateAction<string | null>>;
  setCopyLinkTarget: Dispatch<SetStateAction<"section" | "comment" | "heading" | "document">>;
  switchMode: (next: DocMode, opts?: { confirmed?: boolean; then?: () => void }) => Promise<boolean>;
  runExport: (format: DocExportFormat) => Promise<void>;
  setFormReplyOpen: Dispatch<SetStateAction<boolean>>;
  setOpenReviewNonce: Dispatch<SetStateAction<number>>;
  modeSuggestAvailable: boolean;
  modeEditAvailable: boolean;
  exportAvailable: boolean;
  handoffAvailable: boolean;
  headerReviewLabel: string | null;
  props: {
    onRegisterCommands?: (reg: DocumentCommandRegistration | null) => void;
    canGoBack?: boolean;
    canGoForward?: boolean;
    trail?: NavTrailItem[];
    filesCanYield?: boolean;
    onHeaderFit?: (report: HeaderFitReport) => void;
    measureHeaderFit?: (level: HeaderLevel) => HeaderMeasurement;
    onDeleteDocument?: (ws: string, path: string) => void;
    deleteByWorkspace?: boolean;
    onRenameDocument?: (ws: string, path: string) => void;
  };
  headerTitle: string;
  mode: DocMode;
  formReplyOpen: boolean;
  exportError: string | null;
  pendingJsonWrite: ReturnType<typeof useHtmlFrameBridge>["pendingJsonWrite"];
  setOverflowOpen: Dispatch<SetStateAction<boolean>>;
  headerModeCount: number;
  headerAccessLabel: AccessPillLabel;
  headerSignoff: HeaderSignoffState;
  overflowOpen: boolean;
  docRegionRef: { current: HTMLDivElement | null };
  proseContainerRef: { current: HTMLDivElement | null };
  captureFloatingAnchors: () => (() => void) | null;
  headerModeOptionList: DocModeOption[];
  exportDisabled: boolean;
  exportBusy: boolean;
  signoffRecordEffective: boolean;
  setIncludeSignoffRecord: ReturnType<typeof useDocExport>["setIncludeSignoffRecord"];
  pmSwitchBlocked: boolean;
  pmSwitchBlockedTitle: string | undefined;
}) {
  /** Bumped by "Ask for sign-off…"; `<SignoffAsks openAskNonce>` opens its
   *  composer on each new positive value. */
  const [askComposerNonce, setAskComposerNonce] = useState(0);

  /**
   * WHICH TABS THIS DOCUMENT OFFERS (the board's `tabs()`).
   *
   * Comments and History always — every document has both questions, even a
   * JSON dashboard nobody can comment on ("who changed the data" is exactly
   * what a data store is asked). Nothing else: a remembered or requested tab
   * that is not one of these falls back through `clampInspectorTab`.
   */
  const inspectorTabs: InspectorTabSpec[] = [];
  // …with one exception to "always": a document that carries no markers at all
  // (a JSON dashboard, a Google-ref pointer) has nothing a Comments tab could
  // show, and the header already drops the count button for the same reason.
  if (docSupportsMarkers) inspectorTabs.push({ id: "comments", label: "Comments" });
  inspectorTabs.push({ id: "history", label: "History" });
  /** Render-time clamp — what actually renders. See `clampInspectorTab`, and
   *  the effect below for why the clamp does not stop at rendering. */
  const clampedInspectorTab = clampInspectorTab(inspectorTab, inspectorTabs);

  /**
   * …AND WRITE THE CLAMP BACK, once it has bitten on an OPEN rail.
   *
   * The render-time clamp alone is a lie by omission: it shows Comments while
   * `inspectorTab` still names a tab the row does not draw. So the moment that
   * tab came back — Comments rejoining the row as markers load — the rail
   * swaps to it with no gesture from the reader, unmounting the Comments body
   * they were using and taking any half-typed reply with it. "The tab I asked
   * for is unavailable" is a decision, and a decision that is re-decided for
   * you a second later is the bug.
   *
   * Gated on `inspectorOpen`, which is what makes this safe rather than
   * destructive. While the rail is CLOSED the tab row is only a request — and
   * a document open lands before its format is known. Writing back there would
   * erase a remembered tab before the document arrived. The doc-open effect
   * force-closes the rail, so that whole window is excluded by this one
   * condition.
   *
   * The render-time clamp stays exactly as it was: it is what keeps a body
   * that cannot render from painting a frame. This only makes the REQUEST
   * agree with it afterwards.
   */
  useEffect(() => {
    if (!inspectorOpen) return;
    if (clampedInspectorTab === inspectorTab) return;
    setInspectorTab(clampedInspectorTab);
    // The memory is the same request, keyed per document — leaving it naming
    // the withdrawn tab would reinstate the swap on the next open of this document.
    if (state.status === "loaded") {
      rememberInspectorTab(state.ws, state.path, clampedInspectorTab);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `state` is the
    // whole load result; only its ws/path matter here.
  }, [inspectorOpen, clampedInspectorTab, inspectorTab, state]);

  /**
   * "Tab X is showing", off the CLAMPED tab — the one that actually renders.
   * Every site that used to read `commentsExpanded` had to be re-decided as
   * either one of these (TAB-scoped: the in-place margin, the sign-off
   * composer's nonce, the three panel mounts) or `inspectorOpen` (RAIL-scoped:
   * the count button's pressed state). Clamped,
   * because a remembered tab this document does not offer falls back to
   * Comments, and the body that renders must be the one the tab row shows.
   */
  const commentsExpanded = inspectorOpen && clampedInspectorTab === "comments";
  const historyExpanded = inspectorOpen && clampedInspectorTab === "history";

  /**
   * #406 Phase 2: NEVER STRAND A VERSION PREVIEW.
   *
   * `collapseRightPanel("history")` used to clear `previewContent` as part of
   * arbitration, and that was the only guard: a history preview is rendered
   * over the buffer by the DOCUMENT, not by the panel, so hiding the panel
   * while a prior version is on screen leaves the reader staring at
   * yesterday's prose with nothing still saying so and no row to deselect.
   * Arbitration is gone, but the same hole opens the moment the rail switches
   * off History — or closes entirely.
   *
   * Scoped to the HISTORY-driven preview: the sign-off badge's "View approved
   * version" sets the same buffer with `approvedPreviewOpen` true and renders
   * its own way back, and it has nothing to do with the rail.
   */
  useEffect(() => {
    if (!historyExpanded && previewContent !== null && !approvedPreviewOpen) {
      setPreviewContent(null);
    }
  }, [historyExpanded, previewContent, approvedPreviewOpen]);
  /**
   * Asking for sign-off is offered at the write's own rating, `comment`
   * (#1170, revising #406 F3's edit-only verb): a commenting launch lead must
   * be able to ask from the web for what her agent can already ask for her.
   */
  // Issue #469: the same gate the phone reader's ⋯ "Ask for sign-off" reads.
  // Issue #428: a Reviewer seat asks at its approval rung — the server rates
  // an `approval_request` as a comment, and running a review is the seat's job.
  const askSignoffAvailable = askSignoffAvailableFor({
    docSupportsMarkers,
    capabilityCeiling: approvalCeiling,
  });
  /**
   * #406 F10: "View markdown source" is a MARKDOWN verb.
   *
   * On html/json/gref/script the format's own editing surface is Code, and the
   * mode control draws it as a "Source" segment (`modeSourceAvailable`). The
   * overflow row was offered there too, so an editor of a JSON dashboard saw
   * one verb twice under two names — and the row's own comment ("Code is not a
   * tab. It is this row") was only ever true for markdown.
   */
  const viewSourceAvailable = canEditByCapability && headerMarkdownModes;

  // --- the verbs, named once ------------------------------------------------
  // Each is a plain function so the overflow row, the command registry and (in
  // one case) the header button itself all fire the SAME code. A verb that
  // exists twice is a verb that drifts.

  /**
   * The rail's region name for telemetry. `web.shell.region.toggle` predates
   * the fold and its `region` union is owned by `connection/telemetry.ts` —
   * the Comments tab keeps reporting as "annotations" rather than quietly
   * inventing a value that type does not carry.
   */
  function regionNameForTab(tab: InspectorTab): "annotations" | "history" {
    return tab === "history" ? "history" : "annotations";
  }

  /** Report a tab becoming (or ceasing to be) the visible one. */
  function emitInspectorRegion(tab: InspectorTab, open: boolean): void {
    telemetry?.emit("web.shell.region.toggle", {
      region: regionNameForTab(tab),
      state: open ? "expanded" : "collapsed",
      trigger: "manual",
      ...(tab === "comments"
        ? { commentCountBucket: bucketDocCount(headerCommentCount) }
        : {}),
    });
  }

  /**
   * The rail's ONE opener, used by the tab row, the palette and the count
   * button. Opening a tab is not a disclosure of its own — nothing is
   * arbitrated closed — but it IS a region transition for telemetry: the tab
   * that was showing stops showing, and the one asked for starts.
   */
  function showInspectorTab(tab: InspectorTab): void {
    const previous = inspectorOpen ? clampedInspectorTab : null;
    if (previous === tab) return;
    if (previous !== null) emitInspectorRegion(previous, false);
    openInspector(tab);
    emitInspectorRegion(tab, true);
    // History's own fetch is lazy: the tab becoming visible is the gesture
    // that used to be "expand the panel".
    if (tab === "history" && headerWs !== null && headerPath !== null) {
      void docHistoryStore.open(headerWs, headerPath);
    }
  }

  /** The count button and `toggle-inspector`: open or close the RAIL. Opening
   *  lands on Comments — the count on the button is the comments count — and
   *  closing shuts whatever tab was showing, which is why `aria-pressed` reads
   *  `inspectorOpen` rather than "Comments is showing". */
  function headerToggleInspector(): void {
    const next = !inspectorOpen;
    if (next) {
      showInspectorTab("comments");
    } else {
      emitInspectorRegion(clampedInspectorTab, false);
      setInspectorOpen(false);
    }
    if (headerWs !== null) {
      telemetry?.emit("web.comments.toggle", {
        ws: headerWs,
        open: next,
        commentCountBucket: bucketDocCount(headerCommentCount),
      });
    }
  }

  function headerOpenHistory(): void {
    showInspectorTab("history");
  }

  /** The rail control on a document with NO markers (JSON, gref): there is no
   *  comment count to put on a button, but History must stay reachable — "who
   *  changed the data" is exactly the question a data store is asked, and a
   *  verb whose only door is ⌘K is a verb most readers will never find. */
  function headerToggleHistoryOnly(): void {
    if (inspectorOpen) {
      emitInspectorRegion(clampedInspectorTab, false);
      setInspectorOpen(false);
      return;
    }
    showInspectorTab("history");
  }

  /**
   * ZERO THE CONSUMED NONCE once the Comments panel is shut.
   *
   * `SignoffAsks` cannot tell "the overflow row was just clicked" from "the row
   * was clicked, the composer dismissed, and the panel has since been collapsed
   * and reopened" — a fresh mount with a still-set nonce is exactly the
   * sequence the prop exists to serve (see its own comment). So the HOST, which
   * is the only side that can see the panel close, retires the counter there:
   * without this, reopening Comments reopens a composer the reader already
   * dismissed, every time, for the rest of the session.
   *
   * Safe against the opening act itself: `headerAskForSignoff` expands the
   * panel and bumps the counter in one event, so React commits
   * `commentsExpanded === true` alongside the new nonce and this never sees the
   * pair apart.
   */
  useEffect(() => {
    if (!commentsExpanded && askComposerNonce !== 0) setAskComposerNonce(0);
  }, [commentsExpanded, askComposerNonce]);

  /** "Ask for sign-off…" — the composer lives in the Comments panel (#333), so
   *  the verb opens that panel and bumps the nonce `<SignoffAsks>` watches. */
  function headerAskForSignoff(): void {
    expandCommentsPanel();
    setAskComposerNonce((n) => n + 1);
    if (headerWs !== null) {
      telemetry?.emit("web.comments.toggle", {
        ws: headerWs,
        open: true,
        commentCountBucket: bucketDocCount(headerCommentCount),
      });
    }
  }

  /**
   * "Copy link" — the whole document, no fragment.
   *
   * Drives the SAME confirmation / manual-copy-fallback state as the section
   * and comment links, because the denied-clipboard path is the one nobody
   * exercises by hand and a second copy of it would rot. It emits no
   * `web.deeplink.copy`: that event's `target` union has no "document" member
   * and `connection/telemetry.ts` is not this unit's file to widen.
   */
  function headerCopyDocumentLink(): void {
    if (headerWs === null || headerPath === null) return;
    const base = window.location.origin + window.location.pathname;
    const href = buildDeepLinkHref(base, { ws: headerWs, docPath: headerPath, section: null });
    setCopyLinkMessage(null);
    setCopyLinkFallbackUrl(null);
    setCopyLinkTarget("document");
    void (async () => {
      try {
        await navigator.clipboard.writeText(href);
        setCopyLinkMessage("Document link copied");
        setCopyLinkFallbackUrl(null);
      } catch {
        setCopyLinkMessage(null);
        setCopyLinkFallbackUrl(href);
      }
    })();
  }

  // --- the gated command set ------------------------------------------------
  // The DESCRIPTORS (id + label) are rebuilt every render and their signature
  // decides whether the shell is told anything changed. The COMMANDS handed
  // over carry a stable `run` that dereferences the latest runner through a
  // ref — without that indirection the shell would be holding closures from
  // whichever render last changed the signature, and a "Copy link" fired after
  // a doc save would act on a stale `state`.
  const headerRunners: Partial<Record<DocumentCommandId, () => void>> = {
    "toggle-inspector": headerToggleInspector,
    "mode-view": () => switchMode("view"),
    "mode-suggest": () => switchMode("suggest"),
    "mode-edit": () => switchMode("edit"),
    "view-source": () => switchMode("code"),
    "export-docx": () => void runExport("docx"),
    "export-pdf": () => void runExport("pdf"),
    "ask-signoff": headerAskForSignoff,
    "copy-handoff": () => setFormReplyOpen(true),
    "version-history": headerOpenHistory,
    "copy-link": headerCopyDocumentLink,
    review: () => setOpenReviewNonce((n) => n + 1),
  };
  const headerRunnersRef = useRef(headerRunners);
  headerRunnersRef.current = headerRunners;
  const runDocumentCommand = useCallback((id: DocumentCommandId): void => {
    headerRunnersRef.current[id]?.();
  }, []);

  /** The gated set, in the order the palette should print it. A verb the
   *  viewer cannot run right now is ABSENT — a palette full of entries that
   *  explain why they are disabled is the clutter this phase removes. */
  const headerCommandSpecs: Array<{ id: DocumentCommandId; label: string }> = [];
  if (docSupportsMarkers) {
    headerCommandSpecs.push({ id: "toggle-inspector", label: "Comments" });
  }
  headerCommandSpecs.push({ id: "mode-view", label: "Read" });
  if (modeSuggestAvailable) headerCommandSpecs.push({ id: "mode-suggest", label: "Suggest" });
  if (modeEditAvailable) headerCommandSpecs.push({ id: "mode-edit", label: "Edit" });
  if (viewSourceAvailable) {
    headerCommandSpecs.push({ id: "view-source", label: "View markdown source" });
  }
  if (exportAvailable) {
    headerCommandSpecs.push({ id: "export-docx", label: "Export to Word…" });
    headerCommandSpecs.push({ id: "export-pdf", label: "Export to PDF…" });
  }
  if (askSignoffAvailable) {
    headerCommandSpecs.push({ id: "ask-signoff", label: "Ask for sign-off…" });
  }
  if (handoffAvailable) {
    headerCommandSpecs.push({ id: "copy-handoff", label: "Copy agent handoff prompt" });
  }
  headerCommandSpecs.push({ id: "version-history", label: "Version history" });
  headerCommandSpecs.push({ id: "copy-link", label: "Copy link" });
  if (headerReviewLabel !== null) {
    headerCommandSpecs.push({ id: "review", label: headerReviewLabel });
  }

  // The separators are the two ASCII control codes NUL and SOH, neither of
  // which can occur in an id or a label — so two different sets can never
  // collide on one signature.
  const headerCommandSignature = headerCommandSpecs
    .map((spec) => [spec.id, spec.label].join(COMMAND_FIELD_SEP))
    .join(COMMAND_RECORD_SEP);
  const headerCommandSpecsRef = useRef(headerCommandSpecs);
  headerCommandSpecsRef.current = headerCommandSpecs;
  const headerCommands = useMemo<readonly DocumentCommand[]>(
    () =>
      headerCommandSpecsRef.current.map((spec) => {
        const shortcut = DOCUMENT_SHORTCUTS[spec.id];
        return {
          id: spec.id,
          label: spec.label,
          ...(shortcut !== undefined ? { shortcut } : {}),
          run: () => runDocumentCommand(spec.id),
        };
      }),
    // The specs array is rebuilt every render; its SIGNATURE is what decides
    // whether the set actually changed, and id + label are all this reads.
    [headerCommandSignature, runDocumentCommand]
  );

  const onRegisterCommands = props.onRegisterCommands;
  useEffect(() => {
    if (onRegisterCommands === undefined) return;
    if (headerWs === null || headerPath === null) {
      onRegisterCommands(null);
      return;
    }
    onRegisterCommands({
      ws: headerWs,
      path: headerPath,
      title: headerTitle,
      commands: headerCommands,
    });
    // Unmount AND every path change: the shell drops the registration rather
    // than diffing, so a closing document can never leave a command behind.
    return () => onRegisterCommands(null);
  }, [onRegisterCommands, headerWs, headerPath, headerTitle, headerCommands]);

  // --- overflow dismissal ---------------------------------------------------
  // The menu closes on a mode change, a path change, and whenever a modal
  // opens over it. The same string is `dismissKey` for <DocSignoffControls>,
  // whose popover obeys the identical rule.
  const headerDismissKey = [
    headerWs ?? "",
    headerPath ?? "",
    mode,
    formReplyOpen ? "formreply" : "",
    exportError !== null ? "exporterr" : "",
    pendingJsonWrite !== null ? "jsonconfirm" : "",
  ].join("|");
  useEffect(() => {
    setOverflowOpen(false);
  }, [headerDismissKey]);

  const headerFit = useHeaderFit({
    docKey: headerWs !== null && headerPath !== null ? `${headerWs}\u0000${headerPath}` : null,
    modeCount: headerModeCount,
    // Spec 4.1 / T16: what the header holds — mode, the mode set, the chip,
    // Review and Back. A change clears the recorded needs.
    contentKey: [
      mode,
      String(headerModeCount),
      // #1185: the access label changes its width.
      headerModeCount < 2 ? headerAccessLabel : "",
      headerSignoff.chip?.kind ?? "",
      // #741 D11: "· 1 outdated" widens the chip without changing its kind.
      String(headerSignoff.chip?.outdated?.length ?? 0),
      headerReviewLabel ?? "",
      props.canGoBack === true ? "back" : "",
      // #883: Forward and the trail caret widen the measured Back cluster.
      props.canGoForward === true ? "fwd" : "",
      (props.trail?.length ?? 0) > 0 ? "trail" : "",
    ].join("|"),
    filesCanYield: props.filesCanYield ?? false,
    overflowOpen,
    onHeaderFit: props.onHeaderFit,
    measure: props.measureHeaderFit,
    docRegionRef,
    proseContainerRef,
    captureFloating: captureFloatingAnchors,
  });
  const headerLevel = headerFit.level;
  const setModeMenuOpen = headerFit.setModeMenuOpen;
  // The mode menu obeys the overflow's dismissal rule (mode, path, modal).
  useEffect(() => {
    setModeMenuOpen(false);
  }, [headerDismissKey, setModeMenuOpen]);

  // --- the overflow menu's rows ---------------------------------------------
  // Order is the board's. Each row is present only when its gate holds; a verb
  // the viewer can never run is ABSENT, and a verb that is momentarily blocked
  // (a running export, a failed PM serialization) is present and disabled with
  // its reason on `title`.
  const headerOverflowItems: DocOverflowItem[] = [];
  // #759 L4: the mode selector folds into this menu as radio rows, FIRST —
  // before Review and the exports (site 7). ⌘1-3 and the palette still reach
  // `switchMode` directly; these rows are the pointer's way in.
  if (headerLevel === 4 && headerModeCount >= 2) {
    headerOverflowItems.push({
      kind: "group",
      id: "mode",
      label: "Document mode",
      items: headerModeOptionList.map(
        (o): DocOverflowRadioRow => ({
          kind: "radio",
          id: `mode-${o.mode}`,
          label: o.label,
          checked: o.mode === mode,
          ...(o.disabled === true ? { disabled: true } : {}),
          ...(o.title !== undefined ? { title: o.title } : {}),
          onSelect: () => switchMode(o.mode),
        })
      ),
    });
    headerOverflowItems.push({ kind: "separator", id: "sep-mode" });
  }
  // "Review vN…" appears here only in the AUTHORING modes — Edit and Code.
  // Outside them (Read, Suggest) the header draws the primary button itself,
  // and the same verb in both places would be two controls for one act. The
  // relevance matrix puts the primary on the reading surfaces: deciding is
  // what a reader does, and someone in the middle of rewriting the prose is
  // not reviewing it. `DocSignoffControls` gates its own button on the
  // complement of this condition, so exactly one of the two is drawn.
  if ((mode === "edit" || mode === "code") && headerReviewLabel !== null) {
    headerOverflowItems.push({
      kind: "row",
      id: "review",
      label: headerReviewLabel,
      icon: <CheckIcon className="h-4 w-4" />,
      onSelect: () => runDocumentCommand("review"),
    });
    headerOverflowItems.push({ kind: "separator", id: "sep-review" });
  }
  if (exportAvailable) {
    for (const { format } of DOC_EXPORT_FORMATS) {
      headerOverflowItems.push({
        kind: "row",
        id: `export-${format}`,
        label: EXPORT_ROW_LABELS[format],
        icon: <DownloadIcon className="h-4 w-4" />,
        disabled: exportDisabled,
        ...(exportBusy ? { title: "Exporting…" } : {}),
        onSelect: () => void runExport(format),
      });
    }
    headerOverflowItems.push({
      kind: "checkbox",
      id: "export-record",
      label: "Include the sign-off record",
      checked: signoffRecordEffective,
      disabled: exportDisabled,
      onToggle: () => setIncludeSignoffRecord(!signoffRecordEffective),
    });
  }
  if (handoffAvailable) {
    headerOverflowItems.push({
      kind: "row",
      id: "copy-handoff",
      label: "Copy agent handoff prompt",
      icon: <BotIcon className="h-4 w-4" />,
      onSelect: () => runDocumentCommand("copy-handoff"),
    });
  }
  headerOverflowItems.push({
    kind: "row",
    id: "copy-link",
    label: "Copy link",
    ...(DOCUMENT_SHORTCUTS["copy-link"] !== undefined
      ? { shortcut: formatShortcut(DOCUMENT_SHORTCUTS["copy-link"]) }
      : {}),
    icon: <LinkIcon className="h-4 w-4" />,
    onSelect: () => runDocumentCommand("copy-link"),
  });
  // #447: History had no door but the Comments button's tab row and ⌘K. A
  // markdown doc gets it here; a JSON/gref doc already has the bar's clock
  // toggle ("Version history"), so it is not offered twice. Sits in the
  // Copy-link group, which is always non-empty, so no separator changes.
  if (docSupportsMarkers) {
    headerOverflowItems.push({
      kind: "row",
      id: "version-history",
      label: "Version history",
      icon: <ClockIcon className="h-4 w-4" />,
      onSelect: () => runDocumentCommand("version-history"),
    });
  }
  // The separator reads the SAME gates as the rows below it — narrowing a
  // row's gate without narrowing this one leaves a rule with nothing under it
  // (a comment-only grantee on a json doc, since #406 F3/F10).
  if (askSignoffAvailable || viewSourceAvailable) {
    headerOverflowItems.push({ kind: "separator", id: "sep-tail" });
  }
  if (askSignoffAvailable) {
    headerOverflowItems.push({
      kind: "row",
      id: "ask-signoff",
      label: "Ask for sign-off…",
      icon: <CheckIcon className="h-4 w-4" />,
      onSelect: () => runDocumentCommand("ask-signoff"),
    });
  }
  // The owner decision: Code is not a tab. It is this row, and only an editor
  // of a MARKDOWN doc is offered it — every other format draws its own
  // "Source" segment in the mode control. Blocked by the same failed PM
  // serialization that disables the mode segments — it is a mode switch under
  // another name.
  if (viewSourceAvailable) {
    headerOverflowItems.push({
      kind: "row",
      id: "view-source",
      label: "View markdown source",
      ...(DOCUMENT_SHORTCUTS["view-source"] !== undefined
        ? { shortcut: formatShortcut(DOCUMENT_SHORTCUTS["view-source"]) }
        : {}),
      icon: <CodeIcon className="h-4 w-4" />,
      disabled: pmSwitchBlocked,
      ...(pmSwitchBlockedTitle !== undefined ? { title: pmSwitchBlockedTitle } : {}),
      onSelect: () => runDocumentCommand("view-source"),
    });
  }

  // Issue #1648 (spec §7): "Delete…" is the LAST row, after a separator.
  // Absent, never disabled, for a viewer who may not delete: it shows only
  // when the shell offers the act (a host with document delete) and either
  // this read carried the host's `deleteAllowed` fact or the shell knows the
  // caller edits the whole workspace. A refusal after that (a reviewer seat,
  // a ceiling) is the confirmation's own sentence.
  // Issue #1734 (spec D4): "Rename…" sits above the separator that sets
  // "Delete…" apart. The shell passes `onRenameDocument` only to a caller with
  // whole-workspace Edit (D3); absent, the row is absent, never disabled.
  const onRenameDocument = props.onRenameDocument;
  if (onRenameDocument !== undefined && state.status === "loaded") {
    const { ws: renameWs, path: renamePath } = state;
    headerOverflowItems.push({
      kind: "row",
      id: "rename",
      label: "Rename…",
      onSelect: () => onRenameDocument(renameWs, renamePath),
    });
  }

  const onDeleteDocument = props.onDeleteDocument;
  if (
    onDeleteDocument !== undefined &&
    state.status === "loaded" &&
    (state.deleteAllowed === true || props.deleteByWorkspace === true)
  ) {
    const { ws: deleteWs, path: deletePath } = state;
    if (headerOverflowItems.length > 0) headerOverflowItems.push({ kind: "separator", id: "sep-delete" });
    headerOverflowItems.push({
      kind: "row",
      id: "delete",
      label: "Delete…",
      onSelect: () => onDeleteDocument(deleteWs, deletePath),
    });
  }

  return {
    askComposerNonce,
    inspectorTabs,
    clampedInspectorTab,
    commentsExpanded,
    historyExpanded,
    showInspectorTab,
    headerToggleInspector,
    headerToggleHistoryOnly,
    headerDismissKey,
    headerFit,
    headerLevel,
    setModeMenuOpen,
    headerOverflowItems,
  };
}
