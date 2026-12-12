// Test doubles for the WorkingTreeScanner seam (the real scanner is fs-adopt's).
//  - diskScanner(): a small but real-looking scanner — walks the folder, skips
//    every dot segment (so .draftmesh/ and .dm-tmp-* are never seen) and
//    symlinks, and reports paths whose sha256 differs from the tip.
//  - scriptedScanner(): returns queued ScanResults (or throws) and counts calls.
import { createHash } from "node:crypto";
import { lstat, readFile, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import type { ScanChange, ScanResult, StatIndex, WorkingTreeScanner } from "../src/scan-types.js";

const sha = (b: Uint8Array): string => createHash("sha256").update(b).digest("hex");
const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export interface CountingScanner extends WorkingTreeScanner {
  scans: number;
  pathScans: number;
  /** The onDirty callback the store registered (when watch is enabled). */
  dirty: (() => void) | null;
}

async function examine(root: string, path: string, index: StatIndex): Promise<Uint8Array | null> {
  const abs = join(root, ...path.split("/"));
  try {
    const st = await lstat(abs);
    if (!st.isFile()) return null;
    const bytes = new Uint8Array(await readFile(abs));
    const s = await stat(abs);
    index.set(path, { stat: { size: s.size, mtimeMs: s.mtimeMs, ino: s.ino }, sha256: sha(bytes) });
    return bytes;
  } catch {
    return null;
  }
}

async function walk(root: string, rel: string, out: string[]): Promise<void> {
  const names = await readdir(rel === "" ? root : join(root, ...rel.split("/")));
  for (const name of names) {
    if (name.startsWith(".")) continue;
    const path = rel === "" ? name : `${rel}/${name}`;
    const st = await lstat(join(root, ...path.split("/")));
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) await walk(root, path, out);
    else if (st.isFile()) out.push(path);
  }
}

export function diskScanner(opts: { watch?: boolean } = {}): CountingScanner {
  const self: CountingScanner = {
    scans: 0,
    pathScans: 0,
    dirty: null,
    async scan(root, tip) {
      self.scans++;
      const index: StatIndex = new Map();
      const onDisk: string[] = [];
      await walk(root, "", onDisk);
      const changes: ScanChange[] = [];
      const seen = new Set<string>();
      for (const path of onDisk) {
        seen.add(path);
        const bytes = await examine(root, path, index);
        if (bytes === null) continue;
        if (tip.get(path)?.sha256 !== sha(bytes)) changes.push({ path, bytes });
      }
      for (const path of tip.keys()) {
        if (!seen.has(path) && !path.split("/").some((s) => s.startsWith("."))) changes.push({ path, bytes: null });
      }
      changes.sort((a, b) => cmp(a.path, b.path));
      return { changes, complete: true, index, skipped: [] };
    },
    async scanPaths(root, paths, tip) {
      self.pathScans++;
      const index: StatIndex = new Map();
      const changes: ScanChange[] = [];
      for (const path of paths) {
        const bytes = await examine(root, path, index);
        if (bytes === null) {
          if (tip.has(path)) changes.push({ path, bytes: null });
        } else if (tip.get(path)?.sha256 !== sha(bytes)) {
          changes.push({ path, bytes });
        }
      }
      changes.sort((a, b) => cmp(a.path, b.path));
      return { changes, complete: true, index, skipped: [] };
    },
  };
  if (opts.watch === true) {
    self.watch = (_root, onDirty) => {
      self.dirty = onDirty;
      return () => {
        self.dirty = null;
      };
    };
  }
  return self;
}

type Scripted = ScanResult | Error;

/** Each scan()/scanPaths() call takes the next queued result; an empty queue answers "no changes". */
export function scriptedScanner(): CountingScanner & { queue: Scripted[]; pathQueue: Scripted[] } {
  const empty = (): ScanResult => ({ changes: [], complete: true, index: new Map(), skipped: [] });
  const take = (q: Scripted[]): ScanResult => {
    const next = q.shift();
    if (next === undefined) return empty();
    if (next instanceof Error) throw next;
    return next;
  };
  const self = {
    scans: 0,
    pathScans: 0,
    dirty: null as (() => void) | null,
    queue: [] as Scripted[],
    pathQueue: [] as Scripted[],
    async scan() {
      self.scans++;
      return take(self.queue);
    },
    async scanPaths() {
      self.pathScans++;
      return take(self.pathQueue);
    },
  };
  return self;
}

export const bytesOf = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, "utf8"));
