// "See changes since vN" — the sign-off compare (#741 D3–D7).
//
// A member's decision pins the markers-stripped `contentHash` of the version
// they decided on. Once the prose moves, the header says so; this is the piece
// that shows WHAT moved, scoped exactly to the signer's own pinned base.
//
// ONE SHARED COMPARE, TWO MOUNTS. The header's `DocSignoffControls` and the
// inspector's `SignoffAsks` are SIBLINGS in `document-view`, and both offer
// the entry. Both take the same `SeeChangesTarget` from `document-view` (one
// derivation, `seeChangesTarget` below), so the two entry points can never
// name different bases, and both render the same `SignoffCompareDialog`.
//
// The rules this file owns:
//
//   - I1 EXACT BASE. The left side is the content at the decision's own
//     `payload.versionId` — never the nearest version before `decidedAt`,
//     never the chip's newest decision (which may be someone else's), never a
//     History selection. No versionId ⇒ no target ⇒ no entry (absent, never
//     disabled — ADR-021 §1).
//   - I3 ONE STALENESS RULE. Both sides go through the hasher's OWN
//     `stripMarkers` (`@draftmesh/engine/docs/strip-markers`, which
//     `contentHash` calls), so the diff and "stale" agree by construction: a
//     comment added since the decision is not a change here, exactly as it is
//     not a change to the hash.
//   - FROZEN RIGHT SIDE. The right side, its versionId and its hash all come
//     from ONE fresh document read taken at open. Assembling the triple from
//     component state is wrong — `lastSaved`, `savedContentHash` and the
//     header hash advance at different moments. The dialog never re-diffs
//     underneath the reader; when the server-reported hash moves off the
//     frozen one, a status line says so and offers **Compare again**.
//   - DECIDE-AFTER-COMPARE PINS WHAT WAS COMPARED (D7). The frozen
//     `{versionId, contentHash}` is handed to the decide path, which submits
//     it as `baseVersionId`/`expectedContentHash`. If the prose moved, the
//     approval store's existing `content-changed` refusal fires; a
//     comment-only move retries once with a fresh base, as ever.
//   - A FAILED FETCH NEVER OPENS A HALF-INVENTED DIALOG. The caller shows the
//     inline failure line on the popover instead.
//   - GENERATION GUARDS, TWO OF THEM. The host's loaders drop a response that
//     lands after a document switch (they resolve `dropped`); this hook adds
//     its own counter so a second open, a dismissal or a decision change
//     drops an older in-flight open. The compare's counter is its OWN — never
//     shared with "View approved version"'s preview, so the two never cancel
//     each other.
//
// The phone needs none of this: its review screen diffs and snapshots from
// the same `loaded` read, so there is nothing to freeze.

import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from "react";
import type { ApprovalPayload } from "@draftmesh/contracts";
import { stripMarkers } from "@draftmesh/engine/docs/strip-markers";
import {
  approvalVersionOrdinal,
  currentVersionOrdinal,
  type OrdinalVersion,
} from "../workspaces/approval-version-ordinal";
import type { HeaderSignoffState } from "./header-signoff-state";
import { seeChangesFailure, seeChangesLabel } from "./review-popover";
import { VersionCompareDialog } from "./version-compare";

export type SignoffDecisionKind = "approved" | "changes_requested";

/** What "See changes since vN" compares against — the viewer's own newest
 *  standing decision (Q1), at its own pinned version (Q2). */
export interface SeeChangesTarget {
  versionId: string;
  decision: SignoffDecisionKind;
  /** Ordinal of the pinned version, or null when the history cannot number it. */
  sinceOrdinal: number | null;
  /** The decision marker's id and timestamp — the compare's identity (R2). */
  markerId: string;
  decidedAt: string | null;
}

/** A loader's outcome. `dropped` means a newer request (or a document switch)
 *  superseded this one: the caller does nothing at all, not even fail. */
export type CompareLoad<T> = { status: "ok"; value: T } | { status: "failed" } | { status: "dropped" };

/** One document read's content, versionId and hash, taken together. */
export interface CurrentRead {
  content: string;
  versionId: string;
  contentHash: string;
}

export type LoadVersionContent = (versionId: string) => Promise<CompareLoad<string>>;
export type LoadCurrentRead = () => Promise<CompareLoad<CurrentRead>>;

/** The frozen right side's base, handed to the decide path (D7). */
export interface SignoffPin {
  versionId: string;
  contentHash: string;
}

/**
 * The one derivation (#741 D3), from `headerSignoffState`'s own
 * `myLastApproval` — the viewer's newest standing decision of EITHER kind,
 * matched by principalId only. Non-null only when that decision is stale (on
 * real evidence: `contentHash === ""` never accuses) and pins a version.
 * Independent of `reviewOwed.kind`: an ASKED reviewer whose prior decision is
 * stale needs the comparison most.
 */
export function seeChangesTarget(
  header: Pick<HeaderSignoffState, "myLastApproval">,
  contentHash: string,
  history: { versions: readonly OrdinalVersion[]; complete: boolean } | null | undefined
): SeeChangesTarget | null {
  const mine = header.myLastApproval;
  if (mine === null) return null;
  const payload = mine.payload as ApprovalPayload;
  if (contentHash === "" || payload.contentHash === contentHash) return null;
  const versionId = typeof payload.versionId === "string" && payload.versionId !== "" ? payload.versionId : null;
  if (versionId === null) return null;
  return {
    versionId,
    decision: payload.decision === "changes_requested" ? "changes_requested" : "approved",
    sinceOrdinal: approvalVersionOrdinal(history?.versions ?? [], history?.complete === true, versionId),
    markerId: mine.id,
    decidedAt: mine.timestamp ?? null,
  };
}

/** The compare's identity: a new decision (or a re-stamp) is a new compare. */
export function targetKey(target: SeeChangesTarget | null | undefined): string | null {
  return target === null || target === undefined ? null : `${target.markerId}@${target.decidedAt ?? ""}`;
}

/** Dialog title, by decision (§7). */
export function signoffCompareTitle(decision: SignoffDecisionKind, sinceOrdinal: number | null): string {
  if (decision === "changes_requested") {
    return sinceOrdinal === null
      ? "Changes since you requested changes"
      : `Changes since you requested changes on v${sinceOrdinal}`;
  }
  return sinceOrdinal === null
    ? "Changes since your approval"
    : `Changes since your approval of v${sinceOrdinal}`;
}

/** The older column's heading (§7). */
export function signoffCompareColumnLabel(decision: SignoffDecisionKind, sinceOrdinal: number | null): string {
  if (decision === "changes_requested") {
    return sinceOrdinal === null
      ? "When you requested changes"
      : `v${sinceOrdinal} · you requested changes`;
  }
  return sinceOrdinal === null ? "Your approved version" : `v${sinceOrdinal} · you approved`;
}

/** The newer column's heading — the frozen read's number, or "Current". */
export function signoffCompareCurrentLabel(currentOrdinal: number | null): string {
  return currentOrdinal === null ? "Current" : `v${currentOrdinal}`;
}

export const SIGNOFF_COMPARE_SCOPE_NOTE =
  "Comments and other annotations are left out; only the text is compared.";
export const SIGNOFF_COMPARE_EDITED_NOTE =
  "This document was edited after you opened this comparison.";

export interface Frozen {
  target: SeeChangesTarget;
  base: string;
  current: CurrentRead;
}

export interface SignoffCompareController {
  /** The open comparison, or null. */
  frozen: Frozen | null;
  /** The inline failure line for the popover, or null. */
  failure: string | null;
  /** True while an open is in flight. */
  loading: boolean;
  /** Fetch both sides; on success `onOpened` runs and `frozen` is set. */
  open: (target: SeeChangesTarget) => void;
  /** Re-freeze the current comparison from a fresh read (**Compare again**). */
  compareAgain: () => void;
  /** Close the dialog (the caller reopens its popover). Keeps the pin. */
  close: () => void;
  /** Drop the dialog, any in-flight load and the failure line. Keeps the pin:
   *  a decision passes through "nothing open" too, and a REFUSED decision
   *  must still carry the pin on its retry (D7). */
  resetLoad: () => void;
  /** Forget the pin — only on an explicit dismissal or a decision that landed. */
  clearPin: () => void;
  /** Drop everything — dialog, in-flight load, failure, pin. */
  reset: () => void;
  clearFailure: () => void;
  /** The pin the next decision should carry, or null (D7). */
  pin: SignoffPin | null;
}

/**
 * The compare's state machine, shared by both mounts. `onOpened` is how the
 * caller swaps its popover out for the dialog.
 */
export function useSignoffCompare(opts: {
  loadVersionContent: LoadVersionContent | undefined;
  loadCurrentRead: LoadCurrentRead | undefined;
  onOpened: () => void;
}): SignoffCompareController {
  const [frozen, setFrozen] = useState<Frozen | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [pin, setPin] = useState<SignoffPin | null>(null);
  // The compare's OWN generation counter (never shared with the preview's).
  const genRef = useRef(0);
  const onOpenedRef = useRef(opts.onOpened);
  onOpenedRef.current = opts.onOpened;
  const loadVersion = opts.loadVersionContent;
  const loadCurrent = opts.loadCurrentRead;

  const freeze = useCallback(
    (target: SeeChangesTarget, initial: boolean): void => {
      if (loadVersion === undefined || loadCurrent === undefined) return;
      const gen = ++genRef.current;
      setFailure(null);
      setLoading(true);
      void (async () => {
        // In parallel: the base and ONE fresh read for the frozen right side.
        const [base, current] = await Promise.all([loadVersion(target.versionId), loadCurrent()]);
        if (genRef.current !== gen) return;
        setLoading(false);
        if (base.status === "dropped" || current.status === "dropped") return;
        if (base.status !== "ok" || current.status !== "ok") {
          // On a first open this lands on the popover; on Compare again the
          // dialog stays (its edited notice still stands) and prints it too.
          setFailure(seeChangesFailure(target.decision));
          return;
        }
        setFrozen({ target, base: base.value, current: current.value });
        setPin(
          current.value.contentHash !== ""
            ? { versionId: current.value.versionId, contentHash: current.value.contentHash }
            : null
        );
        if (initial) onOpenedRef.current();
      })();
    },
    [loadVersion, loadCurrent]
  );

  const open = useCallback((target: SeeChangesTarget) => freeze(target, true), [freeze]);
  const compareAgain = useCallback(() => {
    if (frozen !== null) freeze(frozen.target, false);
  }, [freeze, frozen]);
  const close = useCallback(() => {
    genRef.current += 1;
    setLoading(false);
    setFrozen(null);
  }, []);
  const resetLoad = useCallback(() => {
    genRef.current += 1;
    setLoading(false);
    setFrozen(null);
    setFailure(null);
  }, []);
  const clearPin = useCallback(() => setPin(null), []);
  const reset = useCallback(() => {
    resetLoad();
    setPin(null);
  }, [resetLoad]);
  const clearFailure = useCallback(() => setFailure(null), []);

  return { frozen, failure, loading, open, compareAgain, close, resetLoad, clearPin, reset, clearFailure, pin };
}

/**
 * The dialog itself — `VersionCompareDialog` over stripped bytes, sign-off
 * copy, no Restore verb, and the status line.
 */
export function SignoffCompareDialog(props: {
  frozen: Frozen;
  /** The live target, when it is still the same decision — its ordinal may
   *  fill in as history pages arrive (I2); the base never changes. */
  liveTarget: SeeChangesTarget | null;
  /** The server-reported, markers-stripped hash as it stands now. */
  contentHash: string;
  history: { versions: readonly OrdinalVersion[]; complete: boolean } | null | undefined;
  loading: boolean;
  /** A failed Compare again, printed in the status line. */
  failure?: string | null | undefined;
  onCompareAgain: () => void;
  onClose: () => void;
}): JSX.Element {
  const { frozen } = props;
  const base = useMemo(() => stripMarkers(frozen.base), [frozen.base]);
  const current = useMemo(() => stripMarkers(frozen.current.content), [frozen.current.content]);
  const sameDecision = props.liveTarget !== null && targetKey(props.liveTarget) === targetKey(frozen.target);
  const sinceOrdinal = sameDecision ? props.liveTarget!.sinceOrdinal : frozen.target.sinceOrdinal;
  const currentOrdinal = currentVersionOrdinal(
    props.history?.versions ?? [],
    props.history?.complete === true,
    frozen.current.versionId
  );
  // R1: the server-reported, stripped hash moved off the frozen one. A
  // comment-only save keeps it equal (R3), so this never fires on a comment.
  const edited =
    props.contentHash !== "" &&
    frozen.current.contentHash !== "" &&
    props.contentHash !== frozen.current.contentHash;
  return (
    <VersionCompareDialog
      versionContent={base}
      currentContent={current}
      ordinal={sinceOrdinal}
      onClose={props.onClose}
      title={signoffCompareTitle(frozen.target.decision, sinceOrdinal)}
      columnLabel={signoffCompareColumnLabel(frozen.target.decision, sinceOrdinal)}
      currentLabel={signoffCompareCurrentLabel(currentOrdinal)}
      status={
        <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span data-dm-signoff-compare-scope>{SIGNOFF_COMPARE_SCOPE_NOTE}</span>
          {edited ? (
            <>
              <span role="status" data-dm-signoff-compare-edited className="font-medium text-amber-700">
                {SIGNOFF_COMPARE_EDITED_NOTE}
              </span>
              <button
                type="button"
                data-dm-signoff-compare-again
                disabled={props.loading}
                onClick={props.onCompareAgain}
                className="font-medium text-accent underline-offset-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-400 disabled:opacity-50"
              >
                Compare again
              </button>
            </>
          ) : null}
          {props.failure !== undefined && props.failure !== null ? (
            <span role="status" data-dm-signoff-compare-failed className="text-red-700">
              {props.failure}
            </span>
          ) : null}
        </span>
      }
    />
  );
}

export { seeChangesLabel };
