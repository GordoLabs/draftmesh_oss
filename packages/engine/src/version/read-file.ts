import type { FileContent, VersionBackend } from "./backend.js";

/**
 * ONE file at ONE version, through the backend's `readFile` when it has one
 * (every real adapter and the encrypting decorator do — issue #235), else a
 * single-path filtered `snapshot`.
 *
 * The fallback keeps the contract exact for backends that omit the method or
 * ignore the filter: a superset map is indexed by `path`, and an unknown ref
 * still throws from `snapshot`. It exists for test doubles; a production
 * backend without `readFile` would be a wiring bug, not a supported mode.
 */
export async function readFileAt(
  backend: VersionBackend,
  ref: string,
  path: string
): Promise<FileContent | null> {
  if (backend.readFile !== undefined) {
    return backend.readFile(ref, path);
  }
  const files = await backend.snapshot(ref, { include: (p) => p === path });
  return Object.prototype.hasOwnProperty.call(files, path) ? (files[path] as FileContent) : null;
}
