import { useEffect, useRef } from "react";
import { capabilityAtLeast } from "@draftmesh/contracts";
import { addresseeDecideRight } from "@draftmesh/engine/docs/addressee-decide-right";
import type { DocReadState, DocReadStore } from "../../workspaces/doc-read-store";
import type { ApprovalOpState } from "../../workspaces/approval-op-store";
import type { SignoffRequestOpState } from "../../workspaces/signoff-request-op-store";
import { principalIds, type CurrentPrincipal } from "../../workspaces/identity-store";
import { forgetSignoffDraft, signoffDraftKey } from "../../workspaces/signoff-draft-memory";

/**
 * The capability derivations of `DocumentView` and its two decision
 * adopt-refresh effects, moved verbatim (#1407 Phase 3). Called at the
 * position the group held in the component, so the effects keep their order.
 */
export function useDocCapabilities({
  state,
  props,
  approvalOpState,
  signoffRequestState,
  docReadStore,
}: {
  state: DocReadState;
  props: { currentPrincipal?: CurrentPrincipal | null };
  approvalOpState: ApprovalOpState;
  signoffRequestState: SignoffRequestOpState;
  docReadStore: DocReadStore;
}) {
  /**
   * The ceiling the server authorized this read at (`x-dm-capability`), or
   * null for an unrestricted principal. Everything below is HONEST SURFACE
   * only — the server re-checks every write regardless. The point is to stop
   * offering affordances whose requests would be rejected, not to enforce.
   */
  const capabilityCeiling = state.status === "loaded" ? (state.capability ?? null) : null;
  const canCommentByCapability =
    capabilityCeiling === null || capabilityAtLeast(capabilityCeiling, "comment");
  const canSuggestByCapability =
    capabilityCeiling === null || capabilityAtLeast(capabilityCeiling, "suggest");
  const canEditByCapability =
    capabilityCeiling === null || capabilityAtLeast(capabilityCeiling, "edit");
  /**
   * Issue #428 (specs/reviewer-seat-design.md D3/D4): the rung the server runs
   * the APPROVAL ops at (`x-dm-approval-capability`), which differs from the
   * ceiling above only for a Reviewer seat — capped to `suggest` for editing,
   * uncapped for approving and signing off, "what the seat is for". The
   * decision controls and "Ask for sign-off…" read THIS; every edit-mode gate
   * stays on `capabilityCeiling`. Absent (the field, or the header) means the
   * same as the ceiling.
   */
  const approvalCeiling =
    state.status === "loaded" ? (state.approvalCapability ?? capabilityCeiling) : null;
  const canApproveByCapability =
    approvalCeiling === null || capabilityAtLeast(approvalCeiling, "edit");
  // ADR-008 Amendment (2026-09-06) §A.2: the addressee of an OPEN sign-off
  // request may decide whatever they hold — by the ONE predicate the daemon
  // door and the phone read too (issues #274, #269): the request must name
  // this principal by id and be someone else's. NOT the header's "asked you"
  // rule (`refMatchesStamp`), which stays deliberately looser for display.
  // Advisory like every ceiling here — the daemon re-checks the ask against
  // the current document inside the write.
  //
  // ONE EXCEPTION TO THE EXCEPTION (issue #285 review, AUD-3): a read the
  // server admitted by ROLE rather than by a grant. The addressee door is the
  // one place a caller below `edit` may record a decision, and the auditor
  // role's whole promise is that its holder records nothing — the daemon gives
  // an auditor the view-only store and refuses her Approve every time. Drawn
  // anyway, she got the buttons plus "You were asked to sign off on this
  // document" and a 403 on the press. Keyed on the PER-READ header, not on the
  // tenant-level auditor role: an auditor of org A holding a real
  // `edit` grant in org B is an ordinary grantee there and must keep the
  // control B's server would honour.
  const roleAdmittedRead = state.status === "loaded" && state.roleAdmitted === true;
  const askedToDecide =
    props.currentPrincipal !== undefined &&
    props.currentPrincipal !== null &&
    state.status === "loaded" &&
    !roleAdmittedRead &&
    addresseeDecideRight(state.markers, principalIds(props.currentPrincipal)).allowed;
  const canDecide = canApproveByCapability || askedToDecide;
  /**
   * Issue #646: may this read ask for the owner-gated reviewer rows? An
   * unrestricted read (the owner or an admin) or a role-admitted one. A
   * capability-capped read could only earn the roster's no-leak 404.
   */
  const rosterReadable = capabilityCeiling === null || roleAdmittedRead;

  // feat-2026-07-16-signoff: after a recorded decision, adopt the daemon's
  // canonical content (the approval marker write moved HEAD and appended a
  // marker) the same way marker ops do — refresh, never local splice.
  const lastApprovalAdoptRef = useRef<string | null>(null);
  useEffect(() => {
    if (approvalOpState.status !== "succeeded") return;
    if (lastApprovalAdoptRef.current === approvalOpState.versionId) return;
    lastApprovalAdoptRef.current = approvalOpState.versionId;
    if (state.status === "loaded") {
      void docReadStore.silentRefresh(state.ws, state.path);
    }
  }, [approvalOpState, state, docReadStore]);

  // Same adopt-refresh for sign-off requests, and it fires on `partial` too:
  // a partial run still WROTE markers, so HEAD moved exactly as it does on a
  // full one. Skipping the refresh there would leave the held base stale (the
  // next write 412s) and the requests that did land would never render.
  const lastSignoffRequestAdoptRef = useRef<string | null>(null);
  useEffect(() => {
    // Forgetting the sent composition belongs HERE, not in SignoffAsks, even
    // though the composer owns the draft. SignoffAsks lives behind
    // `commentsExpanded` and is unmounted whenever History arbitrates
    // Comments closed — so a send whose outcome landed while the panel was shut
    // left the draft in the module map, and a later visit re-seeded the
    // composer with people who had already been asked, above a card naming
    // them. This component is mounted for as long as the document is. Verify
    // round 2.
    // A card's one-click re-send (issue #471 D5) is not the composer's send,
    // and nor is a card's Cancel request (#944 D4): whatever the viewer has
    // composed there is still unsent.
    if (
      signoffRequestState.status === "succeeded" &&
      signoffRequestState.resend !== true &&
      signoffRequestState.cancels === undefined &&
      state.status === "loaded"
    ) {
      forgetSignoffDraft(signoffDraftKey(state.ws, state.path));
    }
    const versionId =
      signoffRequestState.status === "succeeded" || signoffRequestState.status === "partial"
        ? signoffRequestState.versionId
        : null;
    if (versionId === null || versionId === "") return;
    if (lastSignoffRequestAdoptRef.current === versionId) return;
    lastSignoffRequestAdoptRef.current = versionId;
    if (state.status === "loaded") {
      void docReadStore.silentRefresh(state.ws, state.path);
    }
  }, [signoffRequestState, state, docReadStore]);

  return {
    capabilityCeiling,
    rosterReadable,
    canCommentByCapability,
    canSuggestByCapability,
    canEditByCapability,
    approvalCeiling,
    canApproveByCapability,
    roleAdmittedRead,
    askedToDecide,
    canDecide,
  };
}
