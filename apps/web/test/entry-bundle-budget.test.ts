// Entry-door dependency budget (#704).
//
// A cold signed-out visitor needs one screen: the sign-in door behind the
// gate's auth-required arm. Before #704 the account entry statically imported
// the whole protected shell, so that door waited on the shell, react-markdown
// and Lezer: ~468 kB gzip before it could paint. After the split the door's
// static closure is ~142 kB gzip (vendor-react is ~119 kB of that).
//
// THE BUDGET: the modules below — the account entry, the gate and the boot
// screens — must have NO static import path to the protected shell
// (`ui/connection-screens`), to the markdown renderer (`ui/markdown-view`,
// react-markdown / remark / rehype / unified / mdast / micromark), to `App` or
// to `@lezer/*`, `@codemirror/*`, Tiptap or ProseMirror. A dynamic `import()` is a chunk boundary and is not followed;
// type-only imports and exports are erased at build time and are not followed.
//
// This walk is fast and source-level. `bundle-boundaries.ts` makes the same
// assertion against the emitted chunk graph at build time, which also catches
// Rollup co-locating a light module with a heavy one in a shared chunk —
// something a source walk cannot see.

import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const WEB_SRC = path.resolve(__dirname, "../src");
const PACKAGES = path.resolve(__dirname, "../../../packages");

const ENTRY_DOOR_ROOTS = ["root.tsx", "main-app.tsx", "app-gate.tsx", "ui/boot-screens.tsx"];

const FORBIDDEN_SOURCE = ["ui/connection-screens.tsx", "ui/markdown-view.tsx", "App.tsx"];
const FORBIDDEN_PACKAGE = /^(react-markdown|remark-[^/]+|rehype-[^/]+|unified|mdast-[^/]+|micromark[^/]*|@lezer\/[^/]+|@codemirror\/[^/]+|@tiptap\/[^/]+|prosemirror-[^/]+)(\/|$)/;

function resolveFile(base: string): string | null {
  const stem = base.replace(/\.js$/, "");
  for (const candidate of [base, `${stem}.ts`, `${stem}.tsx`, `${stem}/index.ts`, `${stem}/index.tsx`]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/** Resolve a specifier to a source file, or null for an external package. */
function resolveSpecifier(from: string, spec: string): string | null {
  if (spec.startsWith(".")) {
    const resolved = resolveFile(path.resolve(path.dirname(from), spec));
    if (resolved === null) throw new Error(`unresolved ${spec} from ${from}`);
    return resolved;
  }
  const workspace = /^@draftmesh\/(contracts|engine)(?:\/(.+))?$/.exec(spec);
  if (workspace) {
    const resolved = resolveFile(path.join(PACKAGES, workspace[1]!, "src", workspace[2] ?? "index"));
    if (resolved === null) throw new Error(`unresolved ${spec} from ${from}`);
    return resolved;
  }
  return null;
}

/** The runtime (non-type, non-dynamic) import specifiers of one module. */
function staticRuntimeImports(file: string): string[] {
  const source = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const specs: string[] = [];
  for (const statement of source.statements) {
    if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier)) {
      const clause = statement.importClause;
      if (clause?.isTypeOnly) continue;
      const bindings = clause?.namedBindings;
      const allTypeSpecifiers =
        clause !== undefined &&
        clause.name === undefined &&
        bindings !== undefined &&
        ts.isNamedImports(bindings) &&
        bindings.elements.length > 0 &&
        bindings.elements.every((element) => element.isTypeOnly);
      if (allTypeSpecifiers) continue;
      specs.push(statement.moduleSpecifier.text);
    } else if (
      ts.isExportDeclaration(statement) &&
      statement.moduleSpecifier !== undefined &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      !statement.isTypeOnly
    ) {
      specs.push(statement.moduleSpecifier.text);
    }
  }
  return specs;
}

type Violation = { chain: string[] };

function walk(root: string): { visited: Set<string>; violations: Violation[] } {
  const visited = new Set<string>();
  const violations: Violation[] = [];
  const queue: Array<{ file: string; chain: string[] }> = [
    { file: path.join(WEB_SRC, root), chain: [root] },
  ];
  while (queue.length > 0) {
    const { file, chain } = queue.shift()!;
    if (visited.has(file)) continue;
    visited.add(file);
    for (const spec of staticRuntimeImports(file)) {
      if (spec.endsWith(".css")) continue;
      const resolved = resolveSpecifier(file, spec);
      if (resolved === null) {
        if (FORBIDDEN_PACKAGE.test(spec)) violations.push({ chain: [...chain, spec] });
        continue;
      }
      const rel = path.relative(WEB_SRC, resolved);
      if (FORBIDDEN_SOURCE.includes(rel)) {
        violations.push({ chain: [...chain, rel] });
        continue;
      }
      queue.push({ file: resolved, chain: [...chain, path.relative(WEB_SRC, resolved)] });
    }
  }
  return { visited, violations };
}

describe("entry-door dependency budget (#704)", () => {
  it.each(ENTRY_DOOR_ROOTS)("%s has no static path to the shell, markdown or the editor stack", (root) => {
    const { violations } = walk(root);
    expect(violations.map((v) => v.chain.join(" → "))).toEqual([]);
  });

  it("the walker sees the heavy edges it is meant to catch (negative control)", () => {
    // The shell is exactly what the budget keeps out, so a walk from it must
    // flag the markdown renderer and a heavy package, and a walk from `App`
    // must reach the shell. If these stop matching, the walker has gone blind
    // and the budget above would pass vacuously.
    const shell = walk("ui/connection-screens.tsx").violations.map((v) => v.chain.at(-1)!);
    expect(shell).toContain("ui/markdown-view.tsx");
    expect(shell.some((spec) => FORBIDDEN_PACKAGE.test(spec))).toBe(true);
    expect(walk("App.tsx").violations.some((v) => v.chain.at(-1) === "ui/connection-screens.tsx")).toBe(true);
  });
});
