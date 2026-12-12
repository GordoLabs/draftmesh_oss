import * as path from "node:path";
import * as fs from "node:fs/promises";
import { increment } from "@draftmesh/platform/obs/metrics";

export function confineToRoot(rootDir: string, relPath: string): string | null {
  if (relPath === "") return null;
  if (relPath.includes("\0")) return null;
  if (path.isAbsolute(relPath)) return null;

  const segments = relPath.split(/[\\/]/);
  for (const seg of segments) {
    if (seg === "." || seg === "..") return null;
  }

  const resolved = path.resolve(rootDir, relPath);
  const rel = path.relative(rootDir, resolved);

  if (path.isAbsolute(rel) || rel.startsWith("..")) return null;

  return resolved;
}

export async function confineExisting(rootDir: string, relPath: string): Promise<string | null> {
  try {
    const lexical = confineToRoot(rootDir, relPath);
    if (lexical === null) return null;

    let realRoot: string;
    try {
      realRoot = await fs.realpath(rootDir);
    } catch (err) {
      increment("daemon.path_confine.error", {
        code: (err as { code?: string }).code ?? (err as Error).name ?? "unknown",
      });
      return null;
    }

    let realTarget: string;
    try {
      realTarget = await fs.realpath(lexical);
    } catch (err) {
      const leafCode = (err as { code?: string }).code;
      if (leafCode !== "ENOENT" && leafCode !== "ENOTDIR") {
        // Any error other than "leaf truly absent" (ENOENT/ENOTDIR) means the
        // leaf could not be canonicalized — fail closed. This matches the same
        // policy enforced in the ancestor-walk catch below: e.g. ELOOP on the
        // leaf component itself must not be silently skipped and allowed through.
        increment("daemon.path_confine.error", {
          code: leafCode ?? (err as Error).name ?? "unknown",
        });
        return null;
      }
      // ENOENT/ENOTDIR: leaf truly absent — resolve the deepest existing ancestor and
      // verify it stays within the canonical root. This prevents a symlink
      // planted at an intermediate directory from redirecting a write outside
      // the workspace (e.g. inner/ -> /Users/victim/.ssh planted in the repo,
      // then PUT .../inner/authorized_keys writes outside the root).
      let ancestor = lexical;
      let realAncestor: string | null = null;
      while (ancestor !== path.dirname(ancestor)) {
        ancestor = path.dirname(ancestor);
        try {
          realAncestor = await fs.realpath(ancestor);
          break;
        } catch (err) {
          const code = (err as { code?: string }).code;
          // ENOENT: this ancestor doesn't exist yet, keep walking up.
          // ENOTDIR: a non-final path component is a file, keep walking up.
          // Any other error (ELOOP, EACCES, EIO, ENAMETOOLONG, …) means an
          // existing component could not be resolved — fail closed so a
          // hostile symlink crafted to trigger e.g. ELOOP is not silently
          // skipped and allowed through.
          if (code === "ENOENT" || code === "ENOTDIR") continue;
          increment("daemon.path_confine.error", { code: code ?? "unknown" });
          return null;
        }
      }
      if (realAncestor === null) {
        // Could not resolve any ancestor — fall back to checking rootDir itself
        realAncestor = realRoot;
      }
      const ancRel = path.relative(realRoot, realAncestor);
      if (path.isAbsolute(ancRel) || ancRel.startsWith("..")) {
        increment("daemon.path_confine.denied");
        return null;
      }
      return lexical;
    }

    const rel = path.relative(realRoot, realTarget);
    if (path.isAbsolute(rel) || rel.startsWith("..")) {
      increment("daemon.path_confine.denied");
      return null;
    }

    return lexical;
  } catch (err) {
    increment("daemon.path_confine.error", {
      code: (err as { code?: string }).code ?? (err as Error).name ?? "unknown",
    });
    return null;
  }
}
