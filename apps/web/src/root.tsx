// ---------------------------------------------------------------------------
// The one routing decision the bundle makes, and the entry chunk's boundary.
//
// There is one application: the account app (`MainApp`). This module is the
// entry chunk, and the one rule it exists to keep is that THE ENTRY CHUNK STAYS
// FREE OF THE SHELL. `MainApp` is lazy, so the entry carries only React, this
// file and the boot fallback; the connection gate, the protected shell and —
// through the document view — CodeMirror and Tiptap load behind it.
//
// Adding a static import of `./main-app`, `./App`, `ui/connection-screens` or
// anything under `editor/` here compiles, passes every test, and silently
// undoes the split. `bundle-boundaries.ts` checks the emitted graph at build
// time; this comment and code review are the guard before that.
//
// `App` itself is untouched (many tests and e2e harnesses import it directly).
// The branch lives here, above it, so it is testable without reaching into
// `main.tsx`.
// ---------------------------------------------------------------------------

import { Suspense, lazy, type JSX } from "react";

const MainApp = lazy(async () => {
  const mod = await import("./main-app");
  return { default: mod.MainApp };
});

/** The Suspense fallback. Deliberately text, not a skeleton. */
function Booting(): JSX.Element {
  return (
    <p role="status" aria-live="polite" style={{ padding: "1rem", font: "15px system-ui" }}>
      Loading…
    </p>
  );
}

/** The account app behind Suspense; `unknownPath` lets it render the unknown-path state. */
function AccountRoot(props: { unknownPath: boolean }): JSX.Element {
  return (
    <Suspense fallback={<Booting />}>
      <MainApp unknownPath={props.unknownPath} />
    </Suspense>
  );
}

/** The account application has one pathname; document addresses live in its query string. */
export function isKnownAccountPath(pathname: string): boolean {
  return pathname === "/";
}

export function Root(props: { pathname?: string }): JSX.Element {
  const pathname =
    props.pathname ?? (typeof window === "undefined" ? "" : window.location.pathname);
  return <AccountRoot unknownPath={!isKnownAccountPath(pathname)} />;
}
