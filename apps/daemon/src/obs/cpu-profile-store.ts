// ---------------------------------------------------------------------------
// Reading captured CPU profiles (issue #236).
//
// The profiler (obs/cpu-profile.ts) writes `<stateDir>/profiles/cpu-….cpuprofile`
// and, until this existed, that directory was reachable only over SSH — so the
// watchdog's automatic capture, the one artifact that names the function
// behind a stall, was the one thing the `monitor` runbook could not fetch.
// This is the read half behind `GET /v1/diagnostics/profiles[/{name}]`.
//
// Two rules, both about NAMES:
//   - A file is a profile iff its name parses under the profiler's own grammar
//     (parseProfileFileName). Anything else in the directory — a `.tmp`, a
//     human's notes, a stray core dump — is not listed and cannot be fetched.
//   - `open` takes a NAME and joins it under the directory itself. The route
//     never hands it a path, and a name that fails the grammar is null before
//     any filesystem call, which is what makes `..` and `/` unreachable by
//     construction rather than by a sanitizer.
//
// Like the diagnostic-log reader, an unreadable directory THROWS rather than
// answering an empty list: a dead disk that reads as "no profiles" is the same
// lie the records door refuses to tell.
// ---------------------------------------------------------------------------

import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { CpuProfileSummary } from "@draftmesh/contracts";
import { parseProfileFileName } from "./cpu-profile.js";

export interface CpuProfileStore {
  /** Every profile in the directory, newest first. An absent directory is an empty list. */
  list(): Promise<CpuProfileSummary[]>;
  /**
   * Resolve a profile NAME to its file. Null when the name is not a profile
   * name or no such file exists — the route answers both as not_found, which
   * is deliberate: a name that fails the grammar is not a resource.
   */
  open(name: string): Promise<{ path: string; sizeBytes: number } | null>;
}

export interface CpuProfileStoreOptions {
  /** The directory the profiler writes to — `<stateDir>/profiles`. */
  dir: string;
}

function errnoCode(err: unknown): string | undefined {
  return typeof err === "object" && err !== null && typeof (err as { code?: unknown }).code === "string"
    ? (err as { code: string }).code
    : undefined;
}

export function createCpuProfileStore(opts: CpuProfileStoreOptions): CpuProfileStore {
  return {
    async list(): Promise<CpuProfileSummary[]> {
      let names: string[];
      try {
        names = await readdir(opts.dir);
      } catch (err) {
        // No captures yet is the normal state of a healthy daemon.
        if (errnoCode(err) === "ENOENT") return [];
        throw err;
      }
      const profiles: CpuProfileSummary[] = [];
      for (const name of names) {
        const parsed = parseProfileFileName(name);
        if (parsed === null) continue;
        let info: Awaited<ReturnType<typeof stat>>;
        try {
          info = await stat(join(opts.dir, name));
        } catch (err) {
          // Unlinked between readdir and stat — an operator's `rm`, or a
          // future retention sweep. Not ours to report.
          if (errnoCode(err) === "ENOENT") continue;
          throw err;
        }
        if (!info.isFile()) continue;
        profiles.push({
          name,
          size_bytes: info.size,
          trigger: parsed.trigger,
          captured_at: parsed.capturedAt ?? info.mtime.toISOString(),
        });
      }
      // Newest first; the name is a total tiebreak because the stamp is in it.
      profiles.sort((a, b) =>
        a.captured_at === b.captured_at
          ? b.name.localeCompare(a.name)
          : b.captured_at.localeCompare(a.captured_at)
      );
      return profiles;
    },

    async open(name: string): Promise<{ path: string; sizeBytes: number } | null> {
      if (parseProfileFileName(name) === null) return null;
      const path = join(opts.dir, name);
      try {
        const info = await stat(path);
        if (!info.isFile()) return null;
        return { path, sizeBytes: info.size };
      } catch (err) {
        if (errnoCode(err) === "ENOENT") return null;
        throw err;
      }
    },
  };
}
