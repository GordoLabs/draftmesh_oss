import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { bundleBoundaries } from "./bundle-boundaries";

// `pnpm dev:web` (scripts/dev-web.sh) runs the OSS dev host
// (`dev/dev-host.ts`) on 127.0.0.1:5230 and this dev server in front of it. The
// proxy below sends every host route there, so the browser talks to ONE origin
// (this one) and the host's same-origin discovery, cookie sign-in and
// relative URLs all work, with hot reload.
const DEV_HOST_ORIGIN = process.env["DM_DEV_HOST_ORIGIN"] ?? "http://127.0.0.1:5230";

/** Same-origin proxy to the dev host; the Host header is kept as the browser sent it. */
const proxyTo = (ws = false) => ({
  target: DEV_HOST_ORIGIN,
  changeOrigin: false,
  ws,
});

/** CodeMirror/Lezer language packages, which stay out of the vendor chunks. */
const CODEMIRROR_LANGUAGE = /node_modules\/@(codemirror|lezer)\/(lang-(html|json|javascript|css|markdown)|html|json|javascript|css)\//;

// Build output (`dist/`) is the bundle the host serves:
// `index.html` + content-hashed `assets/`.
export default defineConfig(() => {
  return {
    plugins: [react(), tailwindcss(), bundleBoundaries()],
    build: {
      rolldownOptions: {
        output: {
          // Rolldown's manual code splitting (Vite 8, replacing Rollup's
          // `manualChunks`). Like `manualChunks`, a group also captures the
          // dependencies of the modules it matches; `priority` decides which
          // group claims a module two groups reach — React first, so a
          // library that imports React (@tiptap/react, react-markdown) never
          // pulls React into its own chunk and onto every entry's boot path.
          // The CommonJS interop helpers Rollup kept in `\0commonjsHelpers`
          // (once pinned here to vendor-react for hash stability) now live in
          // Rolldown's runtime module, which manual groups always emit as a
          // chunk of its own.
          codeSplitting: {
            groups: [
              { name: "vendor-react", test: /node_modules\/(react|react-dom|scheduler)\//, priority: 50 },
              // Shared Lezer parsing is intentionally separate: the block model
              // needs it without downloading the editor.
              { name: "vendor-lezer", test: /node_modules\/@lezer\/(common|highlight|lr|markdown)\//, priority: 40 },
              // The language packages stay out of vendor-codemirror and load
              // with the format that needs them.
              { name: "vendor-codemirror", test: (id) => /node_modules\/@codemirror\//.test(id) && !CODEMIRROR_LANGUAGE.test(id), priority: 30 },
              { name: "vendor-editor", test: /node_modules\/(@tiptap\/|prosemirror-)/, priority: 20 },
              {
                name: "vendor-markdown",
                test: /node_modules\/(react-markdown|remark-[^/]+|rehype-[^/]+|unified|mdast-[^/]+|micromark[^/]*|hast-util[^/]*|unist-util[^/]*|github-slugger)\//,
                priority: 10,
              },
            ],
          },
        },
      },
    },
    server: {
      // Bind only to loopback even when vite is invoked with --host. Open the
      // printed 127.0.0.1 URL (NOT localhost): the dev host's public origin is
      // http://127.0.0.1:5173, and its cookies and redirects name that origin.
      // strictPort: a busy 5173 must fail loudly rather than move the app to
      // an origin the dev host's redirects do not name.
      host: "127.0.0.1",
      port: 5173,
      strictPort: true,
      proxy: {
        // The API and its `/v1/events` WebSocket.
        "/v1": proxyTo(true),
        // Sign in / sign out.
        "/auth": proxyTo(),
        // Same-origin discovery the app fetches at boot.
        "/__draftmesh": proxyTo(),
        // The sandboxed HTML doc-frame (`GET /doc-frame/{token}`) lives OUTSIDE
        // `/v1`: the single-use capability token in the path is the
        // authorization, and the iframe loads it as a root-relative URL.
        "/doc-frame": proxyTo(),
        // The agent MCP door, and the OAuth discovery documents MCP
        // clients fetch before it (`/.well-known/oauth-*`).
        "/mcp": proxyTo(),
        "/.well-known": proxyTo(),
        // The CLI's browser-approval login (`draftmesh login`): the approval
        // page it opens and the token endpoint it polls. "/cli/", not "/cli":
        // the match is a prefix, and a bare "/cli" would also take /client….
        "/cli/": proxyTo(),
        // Connecting an app to /mcp: registration, the approval page and the token endpoint.
        "/oauth/": proxyTo(),
      },
    },
  };
});
