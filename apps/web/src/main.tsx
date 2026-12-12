import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles.css";
// Side-effect import: populates the #141 opaque-renderer registry before any
// binary document can open. Each renderer itself stays a dynamic import — see
// viewer/register-renderers.ts.
import "./viewer/register-renderers";
import { Root } from "./root";

// Everything below the routing decision is lazy — see root.tsx for why the
// entry chunk stays free of the shell.

// Start account discovery while React is still preparing its first render.
// App still calls connect on mount; the store coalesces that call with this
// in-flight request.
void import("./connection/app-connection").then(({ connectionStore }) =>
  connectionStore.connect()
);

const container = document.getElementById("root");
if (container === null) {
  throw new Error("DraftMesh UI: #root container missing from index.html");
}
createRoot(container).render(
  <StrictMode>
    <Root />
  </StrictMode>
);
