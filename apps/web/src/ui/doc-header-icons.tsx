// The document header's own icons (epic #406, Phase 0+1).
//
// The one-row header and its overflow menu need five glyphs `icons.tsx` does
// not carry — the overflow's own "⋯" trigger, download (export), check
// (review / ask for sign-off), share, and code (view markdown source). They
// live here rather than in `icons.tsx` because that file is shared chrome and
// this set is the header's; a later phase can promote any of them.
//
// Same contract as `icons.tsx`: 16px, stroke 1.5 (the boards' weight for menu
// glyphs), decorative — the enclosing control carries the accessible name.
// Never emoji.

import type { JSX } from "react";

const BASE = {
  "aria-hidden": true as const,
  fill: "none",
  viewBox: "0 0 24 24",
  strokeWidth: 1.5,
  stroke: "currentColor",
};

/** The overflow trigger — three dots in a row, as the boards draw it. */
export function DotsIcon(props: { className?: string }): JSX.Element {
  return (
    <svg {...BASE} className={props.className ?? "h-4 w-4"}>
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M6 12h.01M12 12h.01M18 12h.01"
      />
    </svg>
  );
}

/** Export — a tray with an arrow going down into it. */
export function DownloadIcon(props: { className?: string }): JSX.Element {
  return (
    <svg {...BASE} className={props.className ?? "h-4 w-4"}>
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M12 3.75v10.5m0 0 4-4m-4 4-4-4M3.75 16.5v1.75A2.25 2.25 0 0 0 6 20.5h12a2.25 2.25 0 0 0 2.25-2.25V16.5"
      />
    </svg>
  );
}

/** A decision — the check used for Review and Ask for sign-off. */
export function CheckIcon(props: { className?: string }): JSX.Element {
  return (
    <svg {...BASE} className={props.className ?? "h-4 w-4"}>
      <path strokeLinecap="round" strokeLinejoin="round" d="m4.5 12.5 5 5 10-11" />
    </svg>
  );
}

/** Share — a box with an arrow leaving its top. */
export function ShareIcon(props: { className?: string }): JSX.Element {
  return (
    <svg {...BASE} className={props.className ?? "h-4 w-4"}>
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M12 3.5v11m0-11 3.5 3.5M12 3.5 8.5 7M4.5 13.5v4.75A2.25 2.25 0 0 0 6.75 20.5h10.5a2.25 2.25 0 0 0 2.25-2.25V13.5"
      />
    </svg>
  );
}

/** Source — the angle brackets of "view markdown source". */
export function CodeIcon(props: { className?: string }): JSX.Element {
  return (
    <svg {...BASE} className={props.className ?? "h-4 w-4"}>
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="m8.5 8-4.5 4 4.5 4m7-8 4.5 4-4.5 4m-2.5-11-2 14"
      />
    </svg>
  );
}

/** Outdated — a clock face: the decision describes an earlier version. Used
 *  by the compact sign-off chip (#759), whose kinds must differ by shape and
 *  not by colour alone. */
export function ClockIcon(props: { className?: string }): JSX.Element {
  return (
    <svg {...BASE} className={props.className ?? "h-4 w-4"}>
      <circle cx="12" cy="12" r="8.25" />
      <path strokeLinecap="round" strokeLinejoin="round" d="M12 7.5V12l3 2" />
    </svg>
  );
}

/** Changes requested — a triangle carrying an exclamation mark. */
export function AlertIcon(props: { className?: string }): JSX.Element {
  return (
    <svg {...BASE} className={props.className ?? "h-4 w-4"}>
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M10.3 4.3 2.9 17.25A1.95 1.95 0 0 0 4.6 20.2h14.8a1.95 1.95 0 0 0 1.7-2.95L13.7 4.3a1.95 1.95 0 0 0-3.4 0Z"
      />
      <path strokeLinecap="round" strokeLinejoin="round" d="M12 9.5v4M12 16.75h.01" />
    </svg>
  );
}
