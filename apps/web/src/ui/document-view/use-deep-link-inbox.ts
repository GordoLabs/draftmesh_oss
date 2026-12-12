import { useEffect, useRef, useState } from "react";

/**
 * The deep-link inbox of `DocumentView` (the pending fragment, offset and
 * marker, and the effects that seed them from props), moved verbatim (#1407
 * Phase 3). Called at the position the states held in the component; no
 * effect sat between them and the seeding effects, so effect order holds.
 */
export function useDeepLinkInbox({
  props,
}: {
  props: {
    initialFragment?: { ws: string; path: string; fragment: string } | null;
    initialMarker?: { ws: string; path: string; markerId: string } | null;
    pendingOffset?: { ws: string; path: string; offset: number } | null;
    markerJump?: { ws: string; path: string; markerId: string } | null;
  };
}) {
  // LINK-NAV: fragment to scroll to after the target doc finishes rendering.
  // `ws` is carried so the consume effect only reveals against the matching
  // workspace's doc (guards against a stale/foreign deep-link firing against
  // a different workspace's document that happens to share the same path).
  const [pendingFragment, setPendingFragment] = useState<{ ws: string; path: string; fragment: string } | null>(null);
  // SEARCH Phase B: the command palette's raw-offset counterpart to
  // pendingFragment. Seeded from props.pendingOffset on every identity change
  // (not once — see the prop's doc comment) and consumed by the sibling effect
  // beside the fragment consume effect below.
  const [pendingOffset, setPendingOffset] = useState<{ ws: string; path: string; offset: number } | null>(null);
  // Comment deep-link: the marker id to reveal after the target doc finishes
  // rendering. Same shape and same ws-guard rationale as pendingFragment
  // above; resolution lives in the pure `resolvePendingMarkerReveal`.
  const [pendingMarker, setPendingMarker] = useState<{ ws: string; path: string; markerId: string } | null>(null);

  // Section deep-link: seed pendingFragment from the boot-time prop exactly
  // once, then let the existing LINK-NAV scroll effect (below) consume it the
  // same way it consumes an in-app cross-doc link's fragment.
  const initialFragmentConsumedRef = useRef(false);
  useEffect(() => {
    if (initialFragmentConsumedRef.current) return;
    if (props.initialFragment == null) return;
    initialFragmentConsumedRef.current = true;
    setPendingFragment(props.initialFragment);
  }, [props.initialFragment]);

  // Comment deep-link: seed pendingMarker from the boot-time prop exactly
  // once, mirroring initialFragment above (and NOT props.pendingOffset, which
  // re-seeds on every identity change — that is right for the palette, which
  // can jump repeatedly into an already-open document, and wrong here, where
  // the shell stashes once on cold boot and never clears it back to null; a
  // re-seed would re-reveal the same comment on every unrelated re-render).
  const initialMarkerConsumedRef = useRef(false);
  useEffect(() => {
    if (initialMarkerConsumedRef.current) return;
    if (props.initialMarker == null) return;
    initialMarkerConsumedRef.current = true;
    setPendingMarker(props.initialMarker);
  }, [props.initialMarker]);

  // Issue #939: an in-app marker jump re-seeds on every identity change (see
  // the `markerJump` prop).
  useEffect(() => {
    if (props.markerJump == null) return;
    setPendingMarker(props.markerJump);
  }, [props.markerJump]);

  // SEARCH Phase B: seed the pending offset whenever the shell hands over a new
  // one. The effect re-runs on prop IDENTITY, so a repeat palette jump to the
  // same document at the same offset still reveals (the shell constructs a
  // fresh object per activation) while a re-render with an unchanged prop does
  // nothing.
  useEffect(() => {
    if (props.pendingOffset == null) return;
    setPendingOffset(props.pendingOffset);
  }, [props.pendingOffset]);

  return {
    pendingFragment,
    setPendingFragment,
    pendingOffset,
    setPendingOffset,
    pendingMarker,
    setPendingMarker,
  };
}
