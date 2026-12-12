// Guard: every `@draftmesh/*` workspace module the web app imports at runtime
// (engine, contracts, platform) must be browser-safe — no Node builtin
// (`node:crypto` or bare `crypto`) anywhere in its runtime import graph.
//
// Vitest runs in Node, so a web test that imports a module reaching
// `node:crypto` passes; only the production `vite build` fails ("createHash is
// not exported by __vite-browser-external"). That is how a web import of
// docs/marker-query — which gained a runtime import of docs/sweep-reads.ts
// (`node:crypto`) — broke every deploy on 2026-09-25 with the suite green.
// This walks the same graph statically so the break shows up in `pnpm test`.

import { builtinModules } from "node:module";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "../../..");
const webSrc = join(repoRoot, "apps/web/src");
const packagesDir = join(repoRoot, "packages");

// `import type …` / `export type …` are erased; everything else is runtime.
const IMPORT_RE =
  /^\s*(?:import|export)\s+(?!type\b)(?:[^'"]*?\sfrom\s+)?["']([^"']+)["']/gm;

function listSource(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...listSource(p));
    else if (/\.tsx?$/.test(name)) out.push(p);
  }
  return out;
}

function runtimeSpecifiers(file: string): string[] {
  const src = readFileSync(file, "utf8");
  return [...src.matchAll(IMPORT_RE)].map((m) => m[1]!);
}

/** `@draftmesh/<pkg>/<sub>` → packages/<pkg>/src/<sub>.ts (the `./*` export). */
function resolveWorkspace(spec: string): string | null {
  const m = /^@draftmesh\/([^/]+)(?:\/(.+))?$/.exec(spec);
  if (m === null) return null;
  const base = join(packagesDir, m[1]!, "src", m[2] ?? "index");
  for (const cand of [`${base}.ts`, join(base, "index.ts")]) {
    try {
      if (statSync(cand).isFile()) return cand;
    } catch {
      /* next */
    }
  }
  return null;
}

function resolveRelative(from: string, spec: string): string | null {
  const base = resolve(dirname(from), spec.replace(/\.js$/, ""));
  for (const cand of [`${base}.ts`, `${base}.tsx`, join(base, "index.ts")]) {
    try {
      if (statSync(cand).isFile()) return cand;
    } catch {
      /* next */
    }
  }
  return null;
}

/** `node:crypto`, or an unprefixed `crypto` / `fs/promises` — Vite externalizes both. */
function isBuiltin(spec: string): boolean {
  return spec.startsWith("node:") || builtinModules.includes(spec);
}

/** Returns the import chain to the first `node:*` builtin, or null. */
function findNodeBuiltin(entry: string): string[] | null {
  const seen = new Set<string>();
  const walk = (file: string, chain: string[]): string[] | null => {
    if (seen.has(file)) return null;
    seen.add(file);
    for (const spec of runtimeSpecifiers(file)) {
      if (isBuiltin(spec)) return [...chain, file, spec];
      const next = spec.startsWith(".")
        ? resolveRelative(file, spec)
        : resolveWorkspace(spec);
      if (next === null) continue; // third-party package: Vite resolves its browser field
      const hit = walk(next, [...chain, file]);
      if (hit !== null) return hit;
    }
    return null;
  };
  return walk(entry, []);
}

const engineEntries = [
  ...new Set(
    listSource(webSrc)
      .flatMap(runtimeSpecifiers)
      .filter((s) => s.startsWith("@draftmesh/") && resolveWorkspace(s) !== null)
  ),
].sort();

describe("workspace modules imported by apps/web are browser-safe", () => {
  it("finds the web's engine imports", () => {
    expect(engineEntries).toContain("@draftmesh/engine/docs/principal-match");
  });

  it.each(engineEntries)("%s reaches no Node builtin", (spec) => {
    const entry = resolveWorkspace(spec);
    expect(entry, `cannot resolve ${spec}`).not.toBeNull();
    const chain = findNodeBuiltin(entry!);
    expect(
      chain?.map((p) => p.replace(`${repoRoot}/`, "")).join(" → ") ?? null
    ).toBeNull();
  });
});
