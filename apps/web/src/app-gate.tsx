// The account app's connection gate: one switch over the connection state,
// with the protected shell supplied by the caller.
//
// Why the shell is a parameter (#704): `App.tsx` passes the shell statically —
// the ~60 tests that render `App` see it synchronously, exactly as before —
// while `main-app.tsx` (the production entry) passes a lazy one. A cold
// signed-out visitor then downloads only this gate and `ui/boot-screens`, not
// the shell's graph (first-run, the workspace stores, react-markdown).
//
// KEEP THIS MODULE LIGHT: never import `./ui/connection-screens` (or `./App`)
// here — that static edge is the whole thing the split removes.
// `test/entry-bundle-budget.test.ts` guards it.

import { useEffect, type ComponentType, type JSX } from "react";
import type { DaemonInfo } from "@draftmesh/contracts";
import type { ConnectionStore, DaemonRequest } from "./connection/connection-store";
import type { DiscoveryProvider } from "./connection/discovery";
import type { Telemetry } from "./connection/telemetry";
import { bootRequest } from "./connection/boot-reads";
import { useConnection } from "./connection/use-connection";
import {
  AccessDeniedScreen,
  AuthRequiredScreen,
  ConnectingScreen,
  NotFoundScreen,
  UnauthorizedScreen,
  UnreachableScreen,
  VersionMismatchScreen,
} from "./ui/boot-screens";

/** The props `ProtectedShell` takes — the connected arm's contract. */
export type ShellProps = {
  info: DaemonInfo;
  deviceId: string;
  request: DaemonRequest;
  telemetry?: Telemetry;
  discovery: DiscoveryProvider;
};

/** No-op discovery provider used as a fallback when no real provider is given (e.g. tests). */
const noopDiscovery: DiscoveryProvider = {
  async load(): Promise<unknown> {
    return null;
  },
};

export type AppGateProps = {
  store: ConnectionStore;
  /** Discovery provider forwarded to the shell for the event WebSocket. Defaults to a no-op. */
  discovery?: DiscoveryProvider;
  telemetry?: Telemetry;
  /** Root classified the browser pathname as outside the account SPA. */
  unknownPath?: boolean;
};

export function AppGate(props: AppGateProps & { Shell: ComponentType<ShellProps> }): JSX.Element {
  const { store, Shell } = props;
  const state = useConnection(store);

  useEffect(() => {
    if (store.getState().status === "connecting") void store.connect();
  }, [store]);

  switch (state.status) {
    case "connecting":
      return <ConnectingScreen />;
    case "unreachable":
      return <UnreachableScreen onRetry={() => void store.connect()} />;
    case "unauthorized":
      return <UnauthorizedScreen envelope={state.envelope} />;
    case "version-mismatch":
      return <VersionMismatchScreen />;
    case "auth-required":
      return (
        <AuthRequiredScreen preserveReturnTo={!props.unknownPath} sessionExpired={state.sessionExpired === true} />
      );
    case "access-denied":
      return <AccessDeniedScreen />;
    case "connected":
      if (props.unknownPath) return <NotFoundScreen />;
      return (
        <Shell
          info={state.info}
          deviceId={state.info.deviceId}
          request={bootRequest(state.request)}
          telemetry={props.telemetry}
          discovery={props.discovery ?? noopDiscovery}
        />
      );
  }
}
