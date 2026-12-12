import type { ComponentProps, ReactNode } from "react";
import type { Annotation } from "@draftmesh/contracts";
import type { MarkerOpState } from "../../workspaces/marker-op-store";
import type { CurrentPrincipal } from "../../workspaces/identity-store";
import { AnnotationChip } from "../annotation-chip";
import type { DocMode } from "../doc-mode-memory";
import type { useDocPeople } from "./use-doc-people";
import type { useHeaderModel } from "./use-header-model";
import type { useProseInteraction } from "./use-prose-interaction";
import type { usePanelDerivations } from "./use-surface-handlers";

type ChipProps = ComponentProps<typeof AnnotationChip>;

/**
 * `DocumentView`'s panel chip renderer (`isMarkerBusy` and `renderPanelChip`),
 * moved verbatim (#1407 Phase 3) into a factory called on every render at the
 * position the two declarations held and destructured to the same names.
 * Never memoized: both stay fresh per render, as before. `renderPanelChip`
 * stays a plain function the inspector calls, never a component, and
 * `chipStableHandlers` arrives by identity so AnnotationChip's memo holds.
 */
export function makePanelChipRenderer({
  markerOpState,
  chipStableHandlers,
  flashedMarkerId,
  selectedMarkerId,
  annotatingDisabled,
  suggestionDecisionsDisabled,
  canEditByCapability,
  acceptStales,
  participants,
  mode,
  suggestionTables,
  rosterPartial,
  panelNow,
  props,
  markerRefusal,
}: {
  markerOpState: MarkerOpState;
  chipStableHandlers: Required<
    Pick<
      ChipProps,
      | "onChipActivate"
      | "onReply"
      | "onEditReply"
      | "onWithdrawReply"
      | "onResolve"
      | "onAccept"
      | "onReject"
      | "onAnswer"
      | "onReopen"
      | "onAssign"
      | "onRemoveRequirement"
      | "onCopyLink"
      | "onLoadContextCompare"
    >
  > & { onResolveWithGrace: NonNullable<ChipProps["onResolve"]> };
  flashedMarkerId: ReturnType<typeof useProseInteraction>["flashedMarkerId"];
  selectedMarkerId: ReturnType<typeof useProseInteraction>["selectedMarkerId"];
  annotatingDisabled: boolean;
  suggestionDecisionsDisabled: boolean;
  canEditByCapability: boolean;
  acceptStales: ReturnType<typeof useHeaderModel>["acceptStales"];
  participants: ReturnType<typeof useDocPeople>["participants"];
  mode: DocMode;
  suggestionTables: ReturnType<typeof usePanelDerivations>["suggestionTables"];
  rosterPartial: ReturnType<typeof useDocPeople>["rosterPartial"];
  panelNow: number;
  props: { currentPrincipal?: CurrentPrincipal | null };
  markerRefusal: { markerId: string; message: string } | null;
}): {
  isMarkerBusy: (_markerId: string) => boolean;
  renderPanelChip: (
    m: Annotation,
    chipNumber: number | undefined,
    options?: { graceWindow?: boolean; openReplyOnMount?: boolean }
  ) => ReactNode;
} {
      function isMarkerBusy(_markerId: string): boolean {
        return markerOpState.status === "posting";
      }

      /** Issue #250 D5: ONE chip definition for both the Needs-deciding block
       *  and the main list. A question surfaced at the top of the panel is not
       *  a different chip from the one at its numbered place below — same
       *  handlers, same roster, same number — so the props live here rather
       *  than being written out twice and drifting.
       *
       *  `chipNumber` is always the marker's ordinal in `validMarkers` (its
       *  place in the DOCUMENT), never its index within the questions subset:
       *  the number is how chip→marker navigation is addressed. It is
       *  `undefined` for an ORPHANED marker, which has no place in the
       *  document to navigate to — the chip then renders without the nav
       *  button, as it already does in the orphaned section. */
      function renderPanelChip(
        m: Annotation,
        chipNumber: number | undefined,
        /** #406 P1: whether resolving from THIS copy of the chip opens a grace
         *  window. True for the list, where the chip survives its own resolve
         *  and keeps the `undoOffered` strip it set. FALSE for the
         *  Needs-deciding block: a question resolved there leaves
         *  `openQuestions` and that chip unmounts whatever the list does, so a
         *  window would only put a fresh, strip-less, numberless chip carrying
         *  a green "Resolved" pill into the open list for six seconds. */
        options?: { graceWindow?: boolean; openReplyOnMount?: boolean }
      ): ReactNode {
        const graceWindow = options?.graceWindow !== false;
        return (
          <AnnotationChip
            /* The key is the marker id ALONE. #406 numbers chips over the OPEN
               set, so resolving one thread renumbers every later one — with the
               number in the key, that renumbering remounted each of those chips
               and threw away any half-typed reply or answer (WEB-014's
               compose-survives-silent-refresh invariant). The id is stable and
               unique among siblings, which is what a key has to be. */
            key={m.id}
            marker={m}
            {...(chipNumber !== undefined ? { chipNumber } : {})}
            onChipActivate={chipStableHandlers.onChipActivate}
            flashed={flashedMarkerId === m.id}
            /* #406 Phase 2: the chip the reader is on, drawn as the board's
               `.tc.sel`. Its anchor is lit in the prose by the same id. */
            selected={selectedMarkerId === m.id}
            onReply={!annotatingDisabled ? chipStableHandlers.onReply : undefined}
            /* #1188: the Resolved row's Reply lands on an open composer. */
            {...(options?.openReplyOnMount === true ? { openReplyOnMount: true } : {})}
            /* #1188: Edit / Withdraw on the viewer's own reply — the same gate
               as Reply. */
            onEditReply={!annotatingDisabled ? chipStableHandlers.onEditReply : undefined}
            onWithdrawReply={!annotatingDisabled ? chipStableHandlers.onWithdrawReply : undefined}
            /* #406 P1: THIS is the resolve that opens a grace window — the one
               fired from a chip in this panel, whose own "Resolved · Undo"
               strip is the only Undo there is. The window opens on the click
               (the chip must not be able to unmount before it) and is
               withdrawn again if the op never lands. Every other onResolve on
               this surface (the orphaned section, the margin) is unchanged. */
            onResolve={
              /* #501: two fixed-identity handlers rather than one inline
                 arrow branching on `graceWindow`, so the chip's memo holds. */
              !annotatingDisabled
                ? graceWindow
                  ? chipStableHandlers.onResolveWithGrace
                  : chipStableHandlers.onResolve
                : undefined
            }
            /* Issue #652: accept/reject are `edit`-rated writes
               (`marker_decide`), so a viewer below `edit` — a Suggest
               grantee, a Reviewer seat — is handed neither. The chip then
               says the suggestion waits for an editor instead of offering a
               button whose only outcome is a 403 and an audit row. Same
               shape as #205's sign-off gating. */
            onAccept={!suggestionDecisionsDisabled && canEditByCapability ? chipStableHandlers.onAccept : undefined}
            acceptStalesLine={acceptStales}
            onReject={!suggestionDecisionsDisabled && canEditByCapability ? chipStableHandlers.onReject : undefined}
            /* #250 D2: Answer resolves, Reopen reverts. Same
               `annotatingDisabled` gate as every other write control — the
               chip renders neither when its handler is absent, so a paused
               buffer never shows a dead button. */
            onAnswer={!annotatingDisabled ? chipStableHandlers.onAnswer : undefined}
            onReopen={!annotatingDisabled ? chipStableHandlers.onReopen : undefined}
            participants={participants}
            onAssign={!annotatingDisabled ? chipStableHandlers.onAssign : undefined}
            onRemoveRequirement={!annotatingDisabled ? chipStableHandlers.onRemoveRequirement : undefined}
            /* Issue #471 D5: the editor half of the reassign right a
               name-only assignee's one-click re-send is offered on. */
            canEdit={canEditByCapability}
            /* #762: Show full change opens in Source while the reader is in
               Code mode (they are already looking at the bytes). */
            preferSource={mode === "code"}
            suggestionTable={suggestionTables.get(m.id) ?? null}
            rosterPartial={rosterPartial}
            busy={isMarkerBusy(m.id)}
            /* NOT gated on annotatingDisabled: copying a link writes nothing
               and cannot provoke the 412 that gate exists to prevent. */
            onCopyLink={chipStableHandlers.onCopyLink}
            onLoadContextCompare={chipStableHandlers.onLoadContextCompare}
            /* #406: one clock for the whole panel, and the signed-in
               principal so the assignee line can say "assigned to you".
               Neither is a permission input. */
            now={panelNow}
            self={props.currentPrincipal ?? null}
            compact
            refusal={markerRefusal !== null && markerRefusal.markerId === m.id ? markerRefusal.message : null}
          />
        );
      }

  return { isMarkerBusy, renderPanelChip };
}

/**
 * The in-app navigation value for every rendered `DmLink` on the document
 * screen, moved verbatim (#1407 Phase 3). A fresh object per call, exactly as
 * the const it replaces; its identity is not load-bearing.
 */
export function docLinkNavigationFor({
  props,
  ws,
  path,
  navigateToDoc,
}: {
  props: { onNavigateDoc?: (ws: string, path: string) => void };
  ws: string;
  path: string;
  navigateToDoc: (navWs: string, navPath: string, fragment?: string) => void;
}) {
      const docLinkNavigation =
        props.onNavigateDoc != null
          ? {
              ws,
              currentPath: path,
              // Review iteration 1 quick-fix (b): links inside the
              // WEB-005 history preview / Task 3.2 "View latest"
              // overlays were dead (a hard-coded no-op onNavigate —
              // DmLink still called preventDefault, so the click did
              // nothing at all). Wire the same in-app navigation the
              // live editor's own internal links use
              // (followLink above), including flushing any
              // unsaved edits in the (still-mounted, just hidden)
              // live buffer first.
              onNavigate: (navWs: string, navPath: string, fragment?: string) => {
                navigateToDoc(navWs, navPath, fragment);
              },
            }
          : null;
  return docLinkNavigation;
}
