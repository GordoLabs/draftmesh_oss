import type { Plugin } from "vite";

/** Packages the signed-out entry door must not load statically (#704). */
const ENTRY_DOOR_FORBIDDEN_NODE_MODULES =
  /node_modules\/(\.pnpm\/[^/]+\/node_modules\/)?(react-markdown|remark-[^/]+|rehype-[^/]+|unified|mdast-[^/]+|micromark[^/]*|@lezer\/[^/]+)\//;
/** App modules the signed-out entry door must not load statically (#704). */
const ENTRY_DOOR_FORBIDDEN_SOURCE = /\/src\/ui\/(connection-screens|markdown-view)\.tsx$/;

/** Verify the emitted graph, where a source-level lazy import alone cannot
 * prove that another static edge has not pulled the editor back into boot. */
export function bundleBoundaries(): Plugin {
  return {
    name: "draftmesh-bundle-boundaries",
    apply: "build",
    generateBundle(_options, bundle) {
      const chunks = Object.values(bundle).filter((output) => output.type === "chunk");
      const byFile = new Map(chunks.map((chunk) => [chunk.fileName, chunk]));
      // Rolldown's manual code splitting always emits its runtime helpers
      // (`\0rolldown/runtime.js`, which also carries the CommonJS interop) as a
      // chunk of their own that every chunk needing them imports. It is
      // bundler code, not app code, so a vendor chunk may depend on it.
      const isRuntimeChunk = (file: string): boolean => {
        const ids = Object.keys(byFile.get(file)?.modules ?? {});
        return ids.length > 0 && ids.every((id) => id.startsWith("\0rolldown/runtime"));
      };
      for (const chunk of chunks.filter((item) => item.name.startsWith("vendor-"))) {
        const appImports = chunk.imports.filter((file) => !byFile.get(file)?.name.startsWith("vendor-") && !isRuntimeChunk(file));
        const appModules = Object.keys(chunk.modules).filter((id) => !id.includes("node_modules/") && /\/src\//.test(id));
        if (appImports.length || appModules.length) this.error(`${chunk.name} depends on app code: ${[...appImports, ...appModules].join(", ")}`);
      }
      const startupBytes: Record<string, number> = {};
      // The shell is lazy behind the app entry (#704), so it is checked as a
      // startup root of its own: the editor stack must stay out of it exactly
      // as it stayed out of the app entry before the split.
      for (const entry of ["main-app.tsx", "ui/connection-screens.tsx"]) {
        const start = chunks.find((chunk) => Object.keys(chunk.modules).some((id) => id.endsWith(`/src/${entry}`)));
        if (!start) this.error(`Missing startup chunk for ${entry}`);
        const visited = new Set<string>();
        const visit = (file: string): void => {
          if (visited.has(file)) return;
          visited.add(file);
          const chunk = byFile.get(file);
          if (!chunk) return;
          const forbidden = Object.keys(chunk.modules).filter((id) =>
            /node_modules\/(@codemirror\/|@tiptap\/|prosemirror-)/.test(id) ||
            /\/src\/(ui\/(document-view|help-panel)|settings\/settings-panel)\.tsx$/.test(id));
          if (forbidden.length) this.error(`${entry} eagerly loads ${forbidden.join(", ")}`);
          // Entry-door budget (#704): a cold signed-out visitor loads only the
          // app entry's static closure before the "Create account" door can
          // paint. That closure must not reach the shell, the
          // markdown stack or Lezer — they load once a route needs them.
          // Measured at the split: ~142 kB gzip, down from ~468 kB.
          if (entry === "main-app.tsx") {
            const door = Object.keys(chunk.modules).filter((id) =>
              ENTRY_DOOR_FORBIDDEN_NODE_MODULES.test(id) || ENTRY_DOOR_FORBIDDEN_SOURCE.test(id));
            if (door.length) this.error(`${entry} entry door eagerly loads ${door.slice(0, 5).join(", ")}`);
          }
          chunk.imports.forEach(visit);
        };
        visit(start.fileName);
        startupBytes[entry] = [...visited].reduce((sum, file) => sum + Buffer.byteLength(byFile.get(file)?.code ?? ""), 0);
      }
      this.emitFile({ type: "asset", fileName: "bundle-audit.json", source: JSON.stringify({ startupBytes, chunks: chunks.map((chunk) => ({ file: chunk.fileName, bytes: Buffer.byteLength(chunk.code), imports: chunk.imports, dynamicImports: chunk.dynamicImports })) }, null, 2) });
    },
  };
}
