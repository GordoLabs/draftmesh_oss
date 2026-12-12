import { useMemo } from "react";
import type { Annotation } from "@draftmesh/contracts";
import type { DocReadState } from "../../workspaces/doc-read-store";
import type { CurrentPrincipal } from "../../workspaces/identity-store";
import { historyIsComplete, ordinalVersions } from "../../workspaces/doc-history-store";
import { accessPillLabel, accessSourceLine } from "../../workspaces/access-summary";
import { docDisplayTitle } from "../../workspaces/doc-display-title";
import {
  acceptStalesLine,
  currentApprovals,
  signedEditWarning,
  type SignedEditWarning,
} from "../../workspaces/signed-edit";
import { seeChangesTarget } from "../signoff-compare";
import { openThreadCount } from "../comments-filters";
import { headerSignoffState, reviewLabel } from "../header-signoff-state";
import type { DocMode } from "../doc-mode-memory";
import { isHeaderOnlyMarker } from "./helpers";
import { NO_MARKERS, PM_SERIALIZE_BLOCKED_REASON } from "./banners";
import type { useDocCapabilities } from "./use-doc-capabilities";
import type { useDocSideLoads } from "./use-doc-side-loads";

type Capabilities = ReturnType<typeof useDocCapabilities>;

/**
 * The header model of `DocumentView` (Epic #406: every value the one constant
 * document header row derives), moved verbatim (#1407 Phase 3) into a custom
 * hook called at the position the block held, so the `headerTitle` memo keeps
 * its hook slot and its deps. The mode option list stays in the component.
 */
export function useHeaderModel({
  state,
  seed,
  savedContentHash,
  editConfirm,
  historyState,
  props,
  canDecide,
  askedToDecide,
  isHtmlDoc,
  isJsonDoc,
  isGrefDoc,
  isScriptDoc,
  canSuggestByCapability,
  canEditByCapability,
  mode,
  capabilityCeiling,
  docSupportsMarkers,
  roleAdmittedRead,
  approvalCeiling,
  pmSerializeFailed,
  pmMounted,
  switchPending,
  exportBusy,
}: {
  state: DocReadState;
  seed: { key: string; content: string; mountId: number } | null;
  savedContentHash: string;
  editConfirm: {
    next: DocMode;
    warning: SignedEditWarning;
    then?: () => void;
  } | null;
  historyState: ReturnType<typeof useDocSideLoads>["historyState"];
  props: { currentPrincipal?: CurrentPrincipal | null };
  canDecide: Capabilities["canDecide"];
  askedToDecide: Capabilities["askedToDecide"];
  isHtmlDoc: boolean;
  isJsonDoc: boolean;
  isGrefDoc: boolean;
  isScriptDoc: boolean;
  canSuggestByCapability: Capabilities["canSuggestByCapability"];
  canEditByCapability: Capabilities["canEditByCapability"];
  mode: DocMode;
  capabilityCeiling: Capabilities["capabilityCeiling"];
  docSupportsMarkers: boolean;
  roleAdmittedRead: Capabilities["roleAdmittedRead"];
  approvalCeiling: Capabilities["approvalCeiling"];
  pmSerializeFailed: boolean;
  pmMounted: boolean;
  switchPending: boolean;
  exportBusy: boolean;
}) {
  const headerWs = state.status === "loaded" ? state.ws : null;
  const headerPath = state.status === "loaded" ? state.path : null;
  const headerMarkers: readonly Annotation[] =
    state.status === "loaded" ? state.markers : NO_MARKERS;

  /**
   * The title is the document's FIRST HEADING, read off the SEEDED content —
   * the committed string the editor mounted on, never the live CM6 view. A
   * render must not read mutable editor state, and re-deriving the title per
   * keystroke would re-parse the whole document for a line that almost never
   * moves.
   *
   * Before the seed lands — and while it still belongs to the previous path —
   * the source is null and `docDisplayTitle` falls back to the basename, which
   * is exactly the "falls back to the filename before load" behaviour wanted.
   */
  const headerSeedContent =
    headerWs !== null &&
    headerPath !== null &&
    seed !== null &&
    seed.key === `${headerWs}::${headerPath}`
      ? seed.content
      : null;
  const headerTitle = useMemo(
    () => docDisplayTitle(headerSeedContent, headerPath ?? ""),
    [headerSeedContent, headerPath]
  );

  /**
   * The header's ONE count: open threads plus open sign-off asks. Resolved
   * threads are not in it — that is the phase's rule.
   *
   * `headerCommentCount` is the OLD number (every panel-listed marker,
   * resolved included) and is kept for the telemetry buckets only, so a
   * bucket's meaning never changes silently underneath a dashboard.
   */
  const headerOpenCount = openThreadCount(headerMarkers);
  const headerCommentCount = headerMarkers.filter(
    (m) => !isHeaderOnlyMarker(m) && (m.orphaned !== true || m.type === "suggestion")
  ).length;

  const headerContentHash =
    savedContentHash !== ""
      ? savedContentHash
      : state.status === "loaded"
        ? state.contentHash
        : "";
  // #741 D12: the open confirm's facts, live. When a refresh clears both
  // triggers the confirm has nothing to say, so it is not drawn.
  const liveEditWarning = editConfirm === null ? null : signedEditWarning(headerMarkers, headerContentHash);
  // #741 D12: the line every Accept confirm carries on a signed document.
  const acceptStales = acceptStalesLine(currentApprovals(headerMarkers, headerContentHash).length, "Accepting");
  const headerHistory =
    historyState.status === "loaded" &&
    historyState.ws === headerWs &&
    historyState.path === headerPath
      ? {
          versions: ordinalVersions(historyState),
          // A budget-truncated search never reports nextCursor null; a
          // history window (#596) does, so the shared test checks both.
          complete: historyIsComplete(historyState),
        }
      : null;
  const headerSignoff = headerSignoffState({
    markers: headerMarkers,
    contentHash: headerContentHash,
    self: props.currentPrincipal ?? null,
    canDecide,
    askedToDecide,
    history: headerHistory,
    currentVersionId: state.status === "loaded" ? state.versionId : null,
    ...(state.status === "loaded" && state.externalDeciders !== undefined
      ? { externalDeciders: state.externalDeciders }
      : {}),
  });
  /**
   * Non-null exactly when the viewer is OWED a review — the gate for the
   * overflow row and for the `review` command. Computed here from
   * `header-signoff-state` directly rather than read back off
   * `<DocSignoffControls>`, so those two gates never depend on what that
   * component chose to draw.
   */
  const headerReviewLabel = reviewLabel(headerSignoff);
  /**
   * #741 D3: "See changes since vN" — ONE derivation, handed to both the
   * header's controls and the inspector's ask cards (siblings), so the two
   * entry points can never name different bases.
   */
  const headerSeeChangesTarget = seeChangesTarget(headerSignoff, headerContentHash, headerHistory);

  // --- the mode control's available segments -------------------------------
  // "code" is the FORMAT's editing surface for html/json/gref/script, labelled
  // "Source" and offered to whoever may edit. On a markdown doc it is reached
  // only through the overflow's "View markdown source" (an owner decision), so
  // its segment appears only once the reader is already in it — otherwise Read
  // would be the only way out and there would be no way back in.
  const headerMarkdownModes = !isHtmlDoc && !isJsonDoc && !isGrefDoc && !isScriptDoc;
  const modeSuggestAvailable = headerMarkdownModes && canSuggestByCapability;
  const modeEditAvailable = headerMarkdownModes && canEditByCapability;
  const modeSourceAvailable =
    (!headerMarkdownModes && canEditByCapability) || (headerMarkdownModes && mode === "code");
  const headerModeCount =
    1 +
    (modeSuggestAvailable ? 1 : 0) +
    (modeEditAvailable ? 1 : 0) +
    (modeSourceAvailable ? 1 : 0);
  // #1185 D1: where there is nothing to choose between, the header says what
  // the reader CAN do here and where that access came from — an access fact,
  // never a mode count. A comment grantee used to be told "Read only".
  const headerAccessLabel = accessPillLabel({
    capability: capabilityCeiling,
    docSupportsMarkers,
    suggestOffered: modeSuggestAvailable,
    roleAdmitted: roleAdmittedRead,
  });
  const headerAccessSourceLine = accessSourceLine({
    capability: capabilityCeiling,
    source: state.status === "loaded" ? (state.accessSource ?? null) : null,
    reviewerSeat: approvalCeiling !== capabilityCeiling && approvalCeiling !== null,
  });
  /** A failed PM serialization blocks LEAVING a PM mode — the same condition
   *  that disables the segments disables "View markdown source", which is a
   *  mode switch by another name. */
  const pmSwitchBlocked = (pmSerializeFailed && pmMounted) || switchPending;
  /** Why the segments are blocked: only a serialize failure has a reason to
   *  show; a switch in flight (#1461 U5.3) settles in a moment. */
  const pmSwitchBlockedTitle = pmSerializeFailed && pmMounted ? PM_SERIALIZE_BLOCKED_REASON : undefined;
  const exportAvailable = headerMarkdownModes;
  const exportDisabled = exportBusy || state.status !== "loaded";

  /** The agent handoff prompt is a clipboard act: offered wherever there are
   *  open comments to hand off. An agent reads them back through its own
   *  door (MCP or the CLI), so no agent roster gates it. */
  const handoffAvailable = docSupportsMarkers && headerOpenCount > 0;

  return {
    headerWs,
    headerPath,
    headerTitle,
    headerOpenCount,
    headerCommentCount,
    headerContentHash,
    liveEditWarning,
    acceptStales,
    headerHistory,
    headerSignoff,
    headerReviewLabel,
    headerSeeChangesTarget,
    headerMarkdownModes,
    modeSuggestAvailable,
    modeEditAvailable,
    modeSourceAvailable,
    headerModeCount,
    headerAccessLabel,
    headerAccessSourceLine,
    pmSwitchBlocked,
    pmSwitchBlockedTitle,
    exportAvailable,
    exportDisabled,
    handoffAvailable,
  };
}
