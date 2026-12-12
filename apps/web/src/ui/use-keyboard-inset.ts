// The on-screen keyboard inset, published as a CSS custom property.
//
// Extracted from the guest app so the phone-shaped surfaces can share one
// implementation: a bottom-sheet composer only sits flush above the keyboard
// if something measures it, and `visualViewport` is the only thing that can.

import { useEffect } from "react";

/**
 * Publish the on-screen keyboard's height as `--dm-kb-inset` so the composer
 * can sit directly above it.
 *
 * PROGRESSIVE ENHANCEMENT ONLY. The composer's baseline layout is a bottom
 * sheet in normal flow at the end of the page, which is already reachable with
 * the keyboard raised; this just makes it sit flush. `visualViewport` is absent
 * in jsdom (and older browsers), so its absence must be a no-op, not a throw.
 */
export function useKeyboardInset(): void {
  useEffect(() => {
    const vv = typeof window === "undefined" ? undefined : window.visualViewport;
    if (!vv) return;
    const apply = (): void => {
      const inset = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
      document.documentElement.style.setProperty("--dm-kb-inset", `${Math.round(inset)}px`);
    };
    apply();
    vv.addEventListener("resize", apply);
    vv.addEventListener("scroll", apply);
    return () => {
      vv.removeEventListener("resize", apply);
      vv.removeEventListener("scroll", apply);
      document.documentElement.style.removeProperty("--dm-kb-inset");
    };
  }, []);
}
