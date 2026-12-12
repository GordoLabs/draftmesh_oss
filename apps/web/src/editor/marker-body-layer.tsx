// Body-marker layer for WEB-011 (Task 3.1 Stage B): a numbered, clickable,
// accessible button rendered directly over each non-orphaned annotation's
// anchor point in the document — the "body marker" half of the
// marker↔chip two-way linkage (the chip half lives in the aside panel /
// AnnotationMargin, see document-view.tsx's handleChipActivate/
// handleMarkerClick).
//
// This is independent of LAYOUT-005's list/in-place viewmode toggle — body
// markers are always present alongside the document whenever there are
// non-orphaned annotations (mirroring the pre-rebuild ProseMarkerLayer, which
// was a permanent affordance layer, not a viewmode-gated one). Positioning
// asks the same `MarginGeometry` AnnotationMargin does (margin-geometry.ts,
// #1460 U4; issue #465: keyed off the marker's resolved anchor), so a badge and
// its chip always agree. The inline chip glyph in the prose is NOT reused here
// because its numbering would have to duplicate the "exclude orphaned, sort by
// spliceByteOffset" rule that only the caller (document-view.tsx) knows.
//
// Raw marker bytes are never rendered — only the numbered button.

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { JSX } from "react";
import type { Annotation } from "@draftmesh/contracts";
import type { MarginGeometry } from "./margin-geometry";

const BUTTON_SIZE_PX = 18;

export function MarkerBodyLayer(props: {
  /** #1460 U4: where each badge goes — see AnnotationMargin's `geometry`. */
  geometry: MarginGeometry;
  /** Non-orphaned annotations, in the SAME order/numbering as the chip list
   *  (chip N = markers[N-1]) — see AnnotationMargin's `markers` prop doc. */
  markers: Annotation[];
  onMarkerClick: (markerId: string) => void;
}): JSX.Element {
  const { geometry, markers, onMarkerClick } = props;

  // Recompute whenever the geometry reports movement, mirroring
  // AnnotationMargin (see its module doc comment for why `markers` prop
  // identity is the doc-changed signal).
  const [, setTick] = useState(0);
  const rootRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => geometry.subscribe(() => setTick((t) => t + 1)), [geometry]);

  // One measured pass after mount (and after the marker set changes): the
  // baseline below is this element's own top, which the FIRST render has no
  // element to read it from. Mirrors AnnotationMargin.
  useLayoutEffect(() => {
    setTick((t) => t + 1);
  }, [geometry, markers]);

  // This layer's own top, not the editor's: `inset: 0` pins it to the prose
  // card's PADDING box, so an editor-relative offset would draw every badge
  // the card's top padding too high (issue #245). Read fresh each render for
  // the same reason the margin does; the first render places nothing.
  const layerTop = rootRef.current?.getBoundingClientRect().top;

  return (
    <div
      ref={rootRef}
      className="dm-marker-body-layer"
      aria-hidden={false}
      style={{ position: "absolute", inset: 0, pointerEvents: "none" }}
    >
      {markers.map((a: Annotation, index: number) => {
        // Issue #465: beside the marker's RESOLVED ANCHOR — the list item it
        // is about — never beside its envelope.
        const top = layerTop === undefined ? null : geometry.topFor(a, layerTop);
        if (top === null) return null; // position unresolvable — hide gracefully
        const number = index + 1;
        const label = a.status === "resolved" ? `comment ${number}, resolved` : `comment ${number}`;
        return (
          <button
            key={a.id}
            type="button"
            data-dm-marker-number={number}
            data-dm-marker-id={`body-${a.id}`}
            aria-label={label}
            onClick={() => onMarkerClick(a.id)}
            style={{
              position: "absolute",
              top,
              left: -BUTTON_SIZE_PX - 4,
              width: BUTTON_SIZE_PX,
              height: BUTTON_SIZE_PX,
              pointerEvents: "auto",
            }}
            className={[
              "inline-flex items-center justify-center rounded-full",
              "text-[10px] font-bold border cursor-pointer",
              "focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-1",
              a.status === "resolved"
                ? "border-emerald-400 bg-emerald-50 text-emerald-700 focus-visible:ring-emerald-500"
                : "border-amber-400 bg-amber-50 text-amber-700 focus-visible:ring-amber-500",
            ].join(" ")}
          >
            {number}
          </button>
        );
      })}
    </div>
  );
}
