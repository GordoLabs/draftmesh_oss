/**
 * #444 — no late-bound `@vite-ignore` imports of in-repo modules.
 *
 * `document-view.tsx` once reached the focused-anchor painters through
 * `import(/* @vite-ignore *\/ SOME_VARIABLE)`. Vitest resolves such a
 * specifier against the source tree, so every test was green — but the
 * production bundle leaves it as a runtime request for a path that does not
 * exist, the SPA fallback answers it with `index.html` (`text/html`), and the
 * highlight never painted. Nothing but a source-level check can see that
 * difference from inside Vitest, so this is one.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC_DIR = path.resolve(fileURLToPath(new URL(".", import.meta.url)), "../src");

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (/\.(ts|tsx)$/.test(name)) out.push(full);
  }
  return out;
}

describe("#444: in-repo modules are imported statically", () => {
  it("no apps/web/src file uses a @vite-ignore dynamic import", () => {
    const offenders = sourceFiles(SRC_DIR)
      .filter((file) => /import\(\s*\/\*\s*@vite-ignore\s*\*\//.test(readFileSync(file, "utf8")))
      .map((file) => path.relative(SRC_DIR, file));
    expect(offenders).toEqual([]);
  });

  it("document-view statically imports the focused-anchor painter", () => {
    const src = readFileSync(path.join(SRC_DIR, "ui/document-view.tsx"), "utf8");
    expect(src).toMatch(
      /^import \{[^}]*\bsetPmFocusedAnchor\b[^}]*\} from "\.\.\/editor\/pm\/pm-focused-anchor";$/m
    );
  });
});
