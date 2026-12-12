// Selection → source-relative anchor, as a hook.
//
// Extracted from the guest app so any read-only rendered surface can offer a
// touch-first "comment on selection" affordance from the same code. It returns
// the raw `AnchorHint` from `domSelectionToAnchor` rather than a surface's own
// anchor type; the guest's `GuestAnchor` is that same shape.

import { useCallback, useEffect, useRef, useState } from "react";
import { domSelectionToAnchor, type AnchorHint } from "../workspaces/selection-anchor";

/**
 * Watch the document selection and resolve it to a SOURCE-relative anchor.
 *
 * `ProseMarkdown` stamps `data-sourcepos` with offsets relative to the string
 * it was handed — so `domSelectionToAnchor(sel, content)` already speaks
 * exactly the coordinate space the caller's wire expects, whether that string
 * is a whole document or a guest's slice. No re-basing, ever.
 *
 * `selectionchange` (rather than mouseup) is what makes this work by touch: iOS
 * and Android finalize a drag-handle selection without any pointer event the
 * page sees.
 *
 * `scope` is optional and OFF by default: with it omitted the whole page's
 * selection counts, which is what a surface that owns its entire viewport (the
 * guest app) wants. Pass a ref to a render root when the surface shares the
 * page with other selectable regions — then a selection with either endpoint
 * outside that element resolves to `null`, as does any selection taken before
 * the root has mounted.
 */
export function useSelectionAnchor(
  content: string,
  enabled: boolean,
  scope?: { current: HTMLElement | null } | null
): AnchorHint | null {
  return useSourcedSelectionAnchor(content, null, enabled, scope)?.hint ?? null;
}

/** An anchor together with the source it was resolved against. */
export interface SourcedAnchor<S> {
  hint: AnchorHint;
  source: S;
}

/**
 * `useSelectionAnchor`, plus the caller's `source` tag (a version id) for the
 * `content` the offsets were RESOLVED against — captured in the same step, so
 * the pair can never disagree. The anchor is recomputed only on
 * `selectionchange`: after a silent re-read swaps `content`, an unchanged
 * selection keeps its old offsets, and `source` still names the version they
 * are exact in (issue #478 — the phone sends that version as the base, so a
 * moved passage becomes a 412 and a re-derive rather than a wrong copy).
 */
export function useSourcedSelectionAnchor<S>(
  content: string,
  source: S,
  enabled: boolean,
  scope?: { current: HTMLElement | null } | null
): SourcedAnchor<S> | null {
  const [anchor, setAnchor] = useState<SourcedAnchor<S> | null>(null);
  const contentRef = useRef(content);
  contentRef.current = content;
  const sourceRef = useRef(source);
  sourceRef.current = source;
  // Held in a ref so the listener identity stays stable no matter how the
  // caller passes the scope.
  const scopeRef = useRef(scope);
  scopeRef.current = scope;

  const recompute = useCallback(() => {
    if (typeof window === "undefined" || typeof window.getSelection !== "function") {
      setAnchor(null);
      return;
    }
    const sel = window.getSelection();
    const scoped = scopeRef.current;
    if (scoped !== undefined && scoped !== null && !selectionWithin(sel, scoped.current)) {
      setAnchor(null);
      return;
    }
    const result = domSelectionToAnchor(sel, contentRef.current);
    setAnchor(result.ok ? { hint: result.hint, source: sourceRef.current } : null);
  }, []);

  useEffect(() => {
    if (!enabled) {
      setAnchor(null);
      return;
    }
    document.addEventListener("selectionchange", recompute);
    return () => document.removeEventListener("selectionchange", recompute);
  }, [enabled, recompute]);

  return enabled ? anchor : null;
}

function selectionWithin(sel: Selection | null, root: HTMLElement | null): boolean {
  if (root === null || sel === null) return false;
  const { anchorNode, focusNode } = sel;
  if (anchorNode === null || focusNode === null) return false;
  return root.contains(anchorNode) && root.contains(focusNode);
}
