// The files the user picked. The renderer holds only a ref; the path stays here.
import { randomUUID } from "node:crypto";
import { open } from "node:fs/promises";
import { basename } from "node:path";
import type { PickedFile } from "../shared/contract";
import { DeployError } from "../shared/internal";

/** Key files are a few KB. */
const MAX_BYTES = 64 * 1024;

export type PickPurpose = "gcp-key" | "ssh-key";

export interface Picker {
  pick(purpose: PickPurpose): Promise<PickedFile | null>;
  /** May be repeated until release(): a sign-in can need a second try with the same file. */
  read(ref: string): Promise<string>;
  release(ref: string): void;
}

export function createPicker(choose: (purpose: PickPurpose) => Promise<string | null>): Picker {
  const paths = new Map<string, string>();
  return {
    async pick(purpose) {
      const path = await choose(purpose);
      if (!path) return null;
      const ref = randomUUID();
      paths.set(ref, path);
      return { ref, name: basename(path) };
    },
    async read(ref) {
      const path = paths.get(ref);
      if (!path) throw new DeployError({ title: "The file is no longer selected.", hint: "Choose the file again." });
      const unreadable = () => new DeployError({ title: "The file could not be read.", hint: "Check that it still exists, then choose it again." });
      const file = await open(path, "r").catch(() => { throw unreadable(); });
      try {
        const info = await file.stat();
        if (!info.isFile()) throw unreadable();
        const buffer = Buffer.alloc(MAX_BYTES + 1);
        const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
        if (bytesRead > MAX_BYTES) {
          throw new DeployError({ title: "This file is too large to be a key.", hint: "Choose the key file itself." });
        }
        return buffer.toString("utf8", 0, bytesRead);
      } finally {
        await file.close();
      }
    },
    release: (ref) => void paths.delete(ref),
  };
}
