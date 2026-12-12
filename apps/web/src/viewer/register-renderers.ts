// ---------------------------------------------------------------------------
// The one place binary-format preview renderers are registered.
//
// The #141 renderer registry is a mutable module singleton, so SOMETHING has
// to populate it before a binary doc opens. That something is this module,
// imported once for its side effect from the web entry (`main.tsx`) — above
// the routing decision in `root.tsx`, so registration cannot depend on which
// half of the app a viewer happens to land in.
//
// Every entry is a DYNAMIC import, and that is load-bearing twice over: it is
// the app's code-splitting mechanism (a multi-hundred-KB parser is fetched
// only when a doc of that format is actually opened, never by the entry
// chunk), and it keeps the parser BUNDLED rather than CDN-loaded, which the
// self-only CSP (`script-src 'self'`) requires.
//
// Importing this module has no cost beyond the registry writes themselves —
// the renderer chunks are not fetched here.
// ---------------------------------------------------------------------------

import { registerOpaqueRenderer } from "./renderer-registry";

registerOpaqueRenderer("docx", () => import("./renderers/docx-renderer"));
registerOpaqueRenderer("xlsx", () => import("./renderers/xlsx-renderer"));
registerOpaqueRenderer("pptx", () => import("./renderers/pptx-renderer"));
