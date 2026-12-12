// The connection layer every account-tier entry shares: discovery composition,
// the telemetry exporter, and the connection store itself.
//
// It is a LEAF on purpose — it imports nothing from `../ui`, so a surface that
// wants a connection (the desktop layout or the mobile entry) does not drag
// CodeMirror and Tiptap into its chunk to get one.
//
// Everything here is module scope, and deliberately never disposed: these are
// page-lifetime singletons, exactly as they were when main-app.tsx built them
// inline. Wrapping them in a factory would change when — and how often —
// construction happens.

import { primeBootReads } from "./boot-reads";
import { createConnectionStore } from "./connection-store";
import { createDiagnosticsExporter } from "./diagnostics-exporter";
import { compositeDiscoveryProvider, sameOriginDiscoveryProvider } from "./discovery";

// The one discovery source: the serving origin's /__draftmesh/discovery
// endpoint, published by the cloud host (sameOrigin payload) and by the Vite
// dev harness.
export const discovery = compositeDiscoveryProvider([sameOriginDiscoveryProvider()]);

// OBS-002: the Telemetry seam's first real exporter. Passed to the connection
// store (which forwards it to every store through ProtectedShell) AND bound to
// the request capability the moment one exists, so events emitted before the
// daemon is reachable are queued rather than lost.
//
// Module scope, and deliberately never disposed: `dispose()` exists for tests.
// Wiring it into a React effect would let StrictMode's double-invoke tear down
// the lifecycle listeners on mount; the page's lifetime is the right scope.
export const telemetry = createDiagnosticsExporter();

export const connectionStore = createConnectionStore({
  discovery,
  telemetry,
  onRequestReady: (request) => {
    telemetry.bind(request);
    primeBootReads(request);
  },
});
