// Key files an administrator chose in the browser. Held in memory until they are used.
import { randomUUID } from "node:crypto";
import type { PickedFile } from "../shared/contract";
import { DeployError } from "../shared/internal";
import type { Picker } from "../main/picker";

/** Key files are a few KB. */
const MAX_LENGTH = 64 * 1024;
const KEEP_MS = 60 * 60_000;
const MOST = 100;

export interface Uploads {
  picker: Picker;
  add(name: string, content: string): PickedFile;
}

export function createUploads(now: () => number = Date.now): Uploads {
  const files = new Map<string, { content: string; until: number }>();
  const live = (ref: string): string | undefined => {
    const file = files.get(ref);
    return file && file.until > now() ? file.content : undefined;
  };
  return {
    add(name, content) {
      for (const ref of files.keys()) if (live(ref) === undefined) files.delete(ref);
      if (files.size >= MOST) files.delete(files.keys().next().value!);
      const ref = randomUUID();
      files.set(ref, { content: content.slice(0, MAX_LENGTH + 1), until: now() + KEEP_MS });
      return { ref, name };
    },
    picker: {
      pick: async () => null,
      async read(ref) {
        const content = live(ref);
        if (content === undefined) throw new DeployError({ title: "The file is no longer selected.", hint: "Choose the file again." });
        if (content.length > MAX_LENGTH) throw new DeployError({ title: "This file is too large to be a key.", hint: "Choose the key file itself." });
        return content;
      },
      release: (ref) => void files.delete(ref),
    },
  };
}
