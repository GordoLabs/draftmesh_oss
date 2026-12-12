// Shared "the selection gesture is over" gate for the floating selection
// popups (SelectionBubble in code view, ReadSelectionMenu on the rendered
// surfaces, and — via its own copy in the sandboxed frame — the doc-frame
// bridge).
//
// A user almost never arrives at a selection instantaneously: they press,
// drag, and release, producing a continuous run of intermediate selections.
// Summoning a popup on the first of those parks a menu under the moving
// cursor for the whole drag. So a popup waits for the gesture to end, which
// is detected two ways because no single one covers every input:
//
//   • pointer state — a mouse/trackpad drag is suppressed outright while the
//     button is held, and the popup appears crisply on release. This is the
//     one that matters for the common case, and it does NOT rely on a timer,
//     so pausing mid-drag still shows nothing.
//   • a settle delay — touch drag-handles on iOS/Android finalize a selection
//     without any pointer event the page sees, and keyboard shift+arrow has
//     no gesture boundary at all. Both are caught by requiring the selection
//     to stop changing.

import { useEffect, useRef, useState } from "react";

/** How long a selection must stay unchanged, with no pointer held down,
 *  before a popup is summoned. Long enough that a run of shift+arrow presses
 *  reads as one gesture; short enough not to feel like lag once you stop. */
export const SELECTION_SETTLE_MS = 350;

/** The popups themselves. A press on one of their buttons is not the start of
 *  a new selection gesture, and treating it as one would unmount the popup
 *  between pointerdown and click — the button would visibly vanish under the
 *  cursor and never fire its handler. */
const POPUP_SELECTOR = "[data-dm-bubble-toolbar],[data-dm-read-selection-menu]";

/** True when a pointer event started inside one of the selection popups. */
export function isInsideSelectionPopup(target: EventTarget | null): boolean {
  if (target === null || !(target instanceof Element)) return false;
  return target.closest(POPUP_SELECTOR) !== null;
}

/** Controls that are pressed, not dragged across. Without this, pressing any
 *  button outside the prose while a selection is live — a mode toggle, a
 *  comments-panel control — reads as "a new selection drag started", and the
 *  popup blinks off for as long as the button is held. Deliberately omits
 *  `a`: a drag really can start on a link inside the prose. */
const CONTROL_SELECTOR =
  "button,input,textarea,select,summary,[role=button],[role=toolbar],[role=menuitem],[role=tab]";

/**
 * True when a pointerdown could plausibly be the start of a text-selection
 * drag — i.e. it landed on content rather than on a control or on a popup.
 *
 * Only gesture STARTS are filtered this way. A release is always a release:
 * a drag that begins in the prose and ends over the sidebar must still end
 * the gesture, or the gate stays shut for good.
 */
export function startsSelectionGesture(target: EventTarget | null): boolean {
  if (target === null || !(target instanceof Element)) return true;
  if (target.closest(POPUP_SELECTOR) !== null) return false;
  return target.closest(CONTROL_SELECTOR) === null;
}

/**
 * True once the selection identified by `key` has settled — i.e. the popup
 * over it may now be shown.
 *
 * `key` is any stable identity for the current selection (`null` when there
 * is none); the caller reads the selection itself at render time, so this
 * hook never has to hold — or go stale on — the selection's own value.
 */
export function useSelectionSettled(key: string | null): boolean {
  const [settled, setSettled] = useState(false);
  const pointerDownRef = useRef(false);
  // The pending settle timer lives in a ref rather than being owned by the
  // `key` effect alone: a press has to be able to CANCEL a settle that was
  // already scheduled (selection sits still, timer starts, user presses to
  // begin a new drag), and the effect's own cleanup only runs when `key`
  // changes — which is one tick too late.
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  function cancelPendingShow(): void {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }

  useEffect(() => {
    function onPointerDown(e: Event): void {
      if (!startsSelectionGesture(e.target)) return;
      pointerDownRef.current = true;
      cancelPendingShow();
      // Hiding is immediate even though showing is deferred: a stale popup
      // left floating over the text through the first third-second of the
      // next drag is the very flicker this gate exists to remove.
      setSettled(false);
    }
    // Release ends the gesture, so this does not wait out SELECTION_SETTLE_MS
    // — that delay exists only for the gestures which never reach here.
    // Unconditional: the selection update for this same release may not have
    // reached the caller's props yet, and callers render nothing for an empty
    // selection anyway, so an early `true` costs nothing and a conditional
    // one would make every mouse user wait out the timer.
    function onPointerUp(e: Event): void {
      if (isInsideSelectionPopup(e.target)) return;
      pointerDownRef.current = false;
      cancelPendingShow();
      setSettled(true);
    }
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("pointerup", onPointerUp);
    // pointercancel too, or a drag the browser takes over (a scroll gesture,
    // a context menu) strands pointerDownRef true and suppresses the popup
    // for the rest of the component's life.
    document.addEventListener("pointercancel", onPointerUp);
    return () => {
      cancelPendingShow();
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("pointerup", onPointerUp);
      document.removeEventListener("pointercancel", onPointerUp);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- cancelPendingShow
    // only touches refs, so it is stable in every way that matters here.
  }, []);

  useEffect(() => {
    cancelPendingShow();
    if (key === null || pointerDownRef.current) {
      setSettled(false);
      return;
    }
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setSettled(true);
    }, SELECTION_SETTLE_MS);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- see above.
  }, [key]);

  return settled;
}
