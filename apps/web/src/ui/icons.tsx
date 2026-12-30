// Shared inline SVG icons for the app chrome (UI review 2026-08-02).
//
// Replaces the raw emoji glyphs (💬 ✏️ 🔗 👥 🕘) previously used in the
// selection menu and the collapsed panel rails: emoji render differently per
// platform, ignore `currentColor`, and clash with the otherwise line-icon
// chrome. All icons are decorative (`aria-hidden`) — the enclosing control
// carries the accessible name.

import type { JSX } from "react";

const BASE = {
  "aria-hidden": true as const,
  fill: "none",
  viewBox: "0 0 24 24",
  strokeWidth: 1.8,
  stroke: "currentColor",
};

export function CommentIcon(props: { className?: string }): JSX.Element {
  return (
    <svg {...BASE} className={props.className ?? "h-4 w-4"}>
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M2.25 12c0 4.556 4.03 8.25 9 8.25a9.76 9.76 0 0 0 2.53-.33c.42.27 1.4.8 3.05 1.06.31.05.55-.25.44-.54-.25-.66-.47-1.53-.52-2.29 1.55-1.46 2.5-3.44 2.5-5.4 0-4.556-4.03-8.25-9-8.25s-9 3.694-9 8.25Z"
      />
    </svg>
  );
}

export function PencilIcon(props: { className?: string }): JSX.Element {
  return (
    <svg {...BASE} className={props.className ?? "h-4 w-4"}>
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="m16.86 4.49 1.69-1.69a1.88 1.88 0 1 1 2.65 2.65L7.83 18.82a4.5 4.5 0 0 1-1.9 1.13L3 20.75l.8-2.93a4.5 4.5 0 0 1 1.13-1.9L16.86 4.49Zm0 0 2.65 2.65"
      />
    </svg>
  );
}

export function LinkIcon(props: { className?: string }): JSX.Element {
  return (
    <svg {...BASE} className={props.className ?? "h-4 w-4"}>
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M13.19 8.688a4.5 4.5 0 0 1 1.242 7.244l-4.5 4.5a4.5 4.5 0 0 1-6.364-6.364l1.757-1.757m13.35-.622 1.757-1.757a4.5 4.5 0 0 0-6.364-6.364l-4.5 4.5a4.5 4.5 0 0 0 1.242 7.244"
      />
    </svg>
  );
}

export function PeopleIcon(props: { className?: string }): JSX.Element {
  return (
    <svg {...BASE} className={props.className ?? "h-4 w-4"}>
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M15 19.13v-.44c0-2.42-1.97-4.38-4.4-4.38H6.9a4.39 4.39 0 0 0-4.4 4.38v.44M12.06 6.56a3.31 3.31 0 1 1-6.62 0 3.31 3.31 0 0 1 6.62 0ZM21.5 18.69v-.38a3.8 3.8 0 0 0-2.94-3.7M15.5 3.83a3.32 3.32 0 0 1 0 5.9"
      />
    </svg>
  );
}

export function DocIcon(props: { className?: string }): JSX.Element {
  return (
    <svg {...BASE} className={props.className ?? "h-4 w-4"}>
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M19.5 14.25v-2.625a3.375 3.375 0 0 0-3.375-3.375h-1.5A1.125 1.125 0 0 1 13.5 7.125v-1.5a3.375 3.375 0 0 0-3.375-3.375H8.25m2.25 0H5.625c-.621 0-1.125.504-1.125 1.125v17.25c0 .621.504 1.125 1.125 1.125h12.75c.621 0 1.125-.504 1.125-1.125V11.25a9 9 0 0 0-9-9Z"
      />
    </svg>
  );
}

export function FolderIcon(props: { className?: string }): JSX.Element {
  return (
    <svg {...BASE} className={props.className ?? "h-4 w-4"}>
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M2.25 12.75V12A2.25 2.25 0 0 1 4.5 9.75h15A2.25 2.25 0 0 1 21.75 12v.75m-8.69-6.44-2.12-2.12a1.5 1.5 0 0 0-1.061-.44H4.5A2.25 2.25 0 0 0 2.25 6v12a2.25 2.25 0 0 0 2.25 2.25h15A2.25 2.25 0 0 0 21.75 18V9a2.25 2.25 0 0 0-2.25-2.25h-5.379a1.5 1.5 0 0 1-1.06-.44Z"
      />
    </svg>
  );
}

export function GlobeIcon(props: { className?: string }): JSX.Element {
  return (
    <svg {...BASE} className={props.className ?? "h-4 w-4"}>
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18Zm0 0c2.5 0 4.5-4.03 4.5-9S14.5 3 12 3m0 18c-2.5 0-4.5-4.03-4.5-9S9.5 3 12 3M3.6 9h16.8M3.6 15h16.8"
      />
    </svg>
  );
}

/** Curly-brace glyph for JSON data docs in the tree. */
export function BracesIcon(props: { className?: string }): JSX.Element {
  return (
    <svg {...BASE} className={props.className ?? "h-4 w-4"}>
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M8 3H7a2 2 0 0 0-2 2v4a2 2 0 0 1-2 2 2 2 0 0 1 2 2v4a2 2 0 0 0 2 2h1M16 3h1a2 2 0 0 1 2 2v4a2 2 0 0 0 2 2 2 2 0 0 0-2 2v4a2 2 0 0 1-2 2h-1"
      />
    </svg>
  );
}

/** Triangle glyph for Google Drive reference docs in the tree (issue #143). */
export function DriveIcon(props: { className?: string }): JSX.Element {
  return (
    <svg {...BASE} className={props.className ?? "h-4 w-4"}>
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M9.25 4.5h5.5l6 10.5-2.75 4.5H6L3.25 15l6-10.5Zm0 0L14.75 15m6 0H9.25M14.75 4.5 6 19.5"
      />
    </svg>
  );
}

/** "New" glyph — the Files-pane header button and the folder-row action. */
export function PlusIcon(props: { className?: string }): JSX.Element {
  return (
    <svg {...BASE} className={props.className ?? "h-4 w-4"}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M12 5v14M5 12h14" />
    </svg>
  );
}

/** Bring a file in: an arrow coming down into a tray. */
export function ImportIcon(props: { className?: string }): JSX.Element {
  return (
    <svg {...BASE} className={props.className ?? "h-4 w-4"}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v11m0 0-4-4m4 4 4-4M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3" />
    </svg>
  );
}

/**
 * "Open in a new tab" glyph — a square with an arrow leaving its top-right
 * corner (issue #313). The conventional mark for this action everywhere else
 * on the web, so it needs no learning; the document-row action in the Files
 * tree carries it.
 */
export function ExternalLinkIcon(props: { className?: string }): JSX.Element {
  return (
    <svg {...BASE} className={props.className ?? "h-4 w-4"}>
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M13.5 6H5.25A2.25 2.25 0 0 0 3 8.25v10.5A2.25 2.25 0 0 0 5.25 21h10.5A2.25 2.25 0 0 0 18 18.75V10.5m-10.5 6L21 3m0 0h-5.25M21 3v5.25"
      />
    </svg>
  );
}

export function BotIcon(props: { className?: string }): JSX.Element {
  return (
    <svg {...BASE} className={props.className ?? "h-4 w-4"}>
      <path
        strokeLinecap="round"
        strokeLinejoin="round"
        d="M12 3.25v2.5m-4.25 0h8.5a3 3 0 0 1 3 3v6a3 3 0 0 1-3 3h-8.5a3 3 0 0 1-3-3v-6a3 3 0 0 1 3-3Z"
      />
      <path strokeLinecap="round" strokeLinejoin="round" d="M9.25 11.75h.01m5.5 0h.01M9.5 15.25h5" />
    </svg>
  );
}

export function ClockIcon(props: { className?: string }): JSX.Element {
  return (
    <svg {...BASE} className={props.className ?? "h-4 w-4"}>
      <path strokeLinecap="round" strokeLinejoin="round" d="M12 6v6l3.5 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z" />
    </svg>
  );
}
