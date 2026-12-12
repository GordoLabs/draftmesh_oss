// App root: one connection gate in front of everything. Every later screen
// renders inside the connected branch — non-connected states can never reach
// a protected screen, and none of them white-screens.
//
// The switch itself lives in `app-gate.tsx`; this module binds it to the
// STATIC `ProtectedShell`, so the tests and e2e harnesses that render `App`
// see the shell synchronously. The production entry (`main-app.tsx`) binds the
// same gate to a lazy shell instead (#704) and must never import this module.

import type { JSX } from "react";
import { AppGate, type AppGateProps } from "./app-gate";
import { ProtectedShell } from "./ui/connection-screens";

export function App(props: AppGateProps): JSX.Element {
  return <AppGate {...props} Shell={ProtectedShell} />;
}
