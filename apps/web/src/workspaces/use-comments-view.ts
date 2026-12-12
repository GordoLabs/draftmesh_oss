// Hook for managing the comments view mode preference (list vs. in-place).
//
// Persistence failures degrade silently to in-memory default (list);
// the hook never throws.
//
// Design notes:
// - `preference` is the user's stored intent; it may differ from `effectiveMode`
//   when canInPlace is false (e.g. Code view active, pane too narrow).
// - `effectiveMode` auto-falls back to "list" without overwriting the stored
//   preference, so a user who chose "inplace" gets it back when the constraint
//   clears.
// - Fallback transitions (canInPlace goes false while preference is "inplace")
//   emit a "fallback" telemetry event exactly once per transition, never on
//   the initial mount when already in list mode.

import { useState, useEffect, useRef, useCallback } from "react";
import type { CommentsViewMode } from "./comments-view-pref";
import { readCommentsViewPref, writeCommentsViewPref } from "./comments-view-pref";
import type { Telemetry } from "../connection/telemetry";
import { bucketDocCount } from "../connection/telemetry";

export interface UseCommentsViewArgs {
  ws: string;
  canInPlace: boolean;
  commentCount: number;
  telemetry?: Telemetry;
}

export interface UseCommentsViewResult {
  preference: CommentsViewMode;
  effectiveMode: CommentsViewMode;
  setMode: (m: CommentsViewMode) => void;
}

/**
 * Manage the comments view-mode preference with graceful fallback.
 *
 * `preference` reflects the user's stored intent (initialized from localStorage
 * via readCommentsViewPref, defaulting to "list" on any failure or absent value).
 *
 * `effectiveMode` is `preference` when canInPlace is true and preference is
 * "inplace"; otherwise always "list". The stored preference is never overwritten
 * by a fallback — the user's intent is preserved for when the constraint clears.
 *
 * `setMode` updates the preference, persists it via writeCommentsViewPref, and
 * emits a "manual" telemetry event. Persistence failures are silently swallowed.
 */
export function useCommentsView(args: UseCommentsViewArgs): UseCommentsViewResult {
  const { ws, canInPlace, commentCount, telemetry } = args;

  const [preference, setPreference] = useState<CommentsViewMode>(() =>
    readCommentsViewPref()
  );

  const effectiveMode: CommentsViewMode =
    preference === "inplace" && canInPlace ? "inplace" : "list";

  // Track the previous effectiveMode to detect fallback transitions.
  // Initialized to effectiveMode (not a sentinel) so we never emit on initial mount.
  const prevEffectiveRef = useRef<CommentsViewMode>(effectiveMode);

  useEffect(() => {
    const prev = prevEffectiveRef.current;
    // Emit fallback telemetry when effectiveMode transitions TO "list" because
    // canInPlace went false while the user's stored preference is still "inplace".
    // Do NOT emit on initial mount (prev === effectiveMode at that point) and
    // do NOT emit for manual changes (those go through setMode below).
    if (
      prev === "inplace" &&
      effectiveMode === "list" &&
      preference === "inplace" &&
      !canInPlace
    ) {
      telemetry?.emit("web.comments.viewmode", {
        ws,
        mode: "list",
        trigger: "fallback",
        commentCountBucket: bucketDocCount(commentCount),
      });
    }
    prevEffectiveRef.current = effectiveMode;
  }, [effectiveMode, canInPlace, preference, ws, commentCount, telemetry]);

  const setMode = useCallback(
    (m: CommentsViewMode) => {
      setPreference(m);
      writeCommentsViewPref(m);
      telemetry?.emit("web.comments.viewmode", {
        ws,
        mode: m,
        trigger: "manual",
        commentCountBucket: bucketDocCount(commentCount),
      });
    },
    [ws, commentCount, telemetry]
  );

  return { preference, effectiveMode, setMode };
}
