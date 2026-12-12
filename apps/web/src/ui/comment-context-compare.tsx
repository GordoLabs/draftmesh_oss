// **See what changed** on a comment whose paragraph moved (#741 D13.4 / D14).
//
// The host stamps a comment (and each reply) with the version it was written
// on, `payload.versionId`. This compares that version with the document as it
// stands now — both sides through the hasher's own `stripMarkers`, so a reply
// or a sign-off landing since is never shown as an edit — and opens at the
// change that holds the comment's quote.
//
// A version id is HOST-LOCAL (sync merges content, not history): a comment
// written on another host and synced here names a version this host may not
// have. The card line still shows (it comes from `blockHash`); a load that
// fails says so inline and never opens a half-invented dialog. A comment with
// no stamp has no link at all (absent, never disabled).
//
// Read-only: no Restore verb, and nothing here writes.

import { useCallback, useMemo, useRef, useState, type JSX } from "react";
import { stripMarkers } from "@draftmesh/engine/docs/strip-markers";
import {
  CONTEXT_CHANGED_SEE,
  CONTEXT_COMPARE_BEFORE,
  CONTEXT_COMPARE_FAILED,
  CONTEXT_COMPARE_NOW,
  CONTEXT_COMPARE_SCOPE,
  CONTEXT_COMPARE_TITLE,
} from "./context-changed-copy";
import type { CompareLoad } from "./signoff-compare";
import { VersionCompareDialog } from "./version-compare";

/** The two sides: the version the comment was written on, and now. */
export interface ContextComparePair {
  older: string;
  newer: string;
}

/** The host's loader. `dropped` (a document switch) does nothing at all. */
export type LoadContextCompare = (versionId: string) => Promise<CompareLoad<ContextComparePair>>;

export function CommentContextCompare(props: {
  versionId: string;
  /** The comment's quote — the dialog opens at the change that holds it. */
  quote: string;
  load: LoadContextCompare;
}): JSX.Element {
  const { versionId, quote, load } = props;
  const [pair, setPair] = useState<ContextComparePair | null>(null);
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(false);
  // A second click, or a close, drops an older in-flight open.
  const genRef = useRef(0);

  const open = useCallback(async () => {
    if (loading) return;
    const gen = ++genRef.current;
    setFailed(false);
    setLoading(true);
    const result = await load(versionId);
    if (genRef.current !== gen) return;
    setLoading(false);
    if (result.status === "dropped") return;
    if (result.status === "failed") {
      setFailed(true);
      return;
    }
    setPair(result.value);
  }, [load, versionId, loading]);

  const close = useCallback(() => {
    genRef.current += 1;
    setLoading(false);
    setPair(null);
  }, []);

  // The hint is matched against stripped text, so it is stripped the same way.
  const hint = useMemo(() => stripMarkers(quote), [quote]);

  const older = useMemo(() => (pair === null ? "" : stripMarkers(pair.older)), [pair]);
  const newer = useMemo(() => (pair === null ? "" : stripMarkers(pair.newer)), [pair]);

  // React events from the portalled dialog bubble through THIS tree, not the
  // DOM's: stop them here so a backdrop click or a key in the dialog never
  // reaches the card's own handlers (activate, navigate).
  return (
    <span onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
      <button
        type="button"
        data-dm-chip-context-see
        // aria-busy, never `disabled`: a focused button that turns disabled
        // drops focus to <body>, and the dialog would then hand focus back
        // there on close instead of to this link.
        aria-busy={loading}
        onClick={() => void open()}
        className="ml-1 font-medium not-italic text-accent underline-offset-2 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-accent-400 aria-busy:opacity-50"
      >
        {CONTEXT_CHANGED_SEE}
      </button>
      {failed ? (
        <span role="status" data-dm-chip-context-failed className="block not-italic text-red-700">
          {CONTEXT_COMPARE_FAILED}
        </span>
      ) : null}
      {pair !== null ? (
        <VersionCompareDialog
          versionContent={older}
          currentContent={newer}
          onClose={close}
          title={CONTEXT_COMPARE_TITLE}
          columnLabel={CONTEXT_COMPARE_BEFORE}
          currentLabel={CONTEXT_COMPARE_NOW}
          status={<span data-dm-context-compare-scope>{CONTEXT_COMPARE_SCOPE}</span>}
          initialChangeHint={hint}
        />
      ) : null}
    </span>
  );
}
