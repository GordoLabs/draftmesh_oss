// The account-tier half of the split in root.tsx: everything that was
// previously wired inline in main.tsx. The discovery composition and the store
// are identical to what `App` receives in tests.
//
// It is a separate module so that `import("./main-app")` is a chunk boundary
// Rollup can honour; inlining this into root.tsx would put the connection store
// (and, transitively, the editor) back in the entry chunk.
//
// The connection layer itself now lives in `connection/app-connection`, which
// is ui-free so a mobile entry can share it without the desktop shell.
//
// #704: the protected shell is a SECOND lazy boundary. A signed-out visitor
// only ever renders the gate's boot screens (the "Sign in" card), so the shell's graph — first-run, the workspace stores,
// react-markdown — must not be a static import of this chunk. This module
// therefore uses `AppGate` with a lazy shell and must never import `./App`
// (which binds the shell statically) or `./ui/connection-screens`.
// `test/entry-bundle-budget.test.ts` and `bundle-boundaries.ts` guard it.

import { Suspense, lazy, type JSX } from "react";
import { AppGate, type ShellProps } from "./app-gate";
import { connectionStore, discovery, telemetry } from "./connection/app-connection";
import { ConnectingScreen, ShellLoadBoundary } from "./ui/boot-screens";

const loadShell = () => import("./ui/connection-screens");

const LazyProtectedShell = lazy(async () => {
  const mod = await loadShell();
  return { default: mod.ProtectedShell };
});

/** The connected arm: the shell behind Suspense, falling back to the connecting screen so the hand-off shows no visual jump. */
function Shell(props: ShellProps): JSX.Element {
  return (
    <ShellLoadBoundary>
      <Suspense fallback={<ConnectingScreen />}>
        <LazyProtectedShell {...props} />
      </Suspense>
    </ShellLoadBoundary>
  );
}

export function MainApp(props: { unknownPath: boolean }): JSX.Element {
  return (
    <AppGate
      store={connectionStore}
      discovery={discovery}
      telemetry={telemetry}
      unknownPath={props.unknownPath}
      Shell={Shell}
    />
  );
}

export default MainApp;
