import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { ulid } from "ulid";

/** Returns a stable device id from <stateDir>/device-id, creating it if absent. */
export async function resolveDeviceId(stateDir: string): Promise<string> {
  const idPath = join(stateDir, "device-id");

  try {
    const raw = await readFile(idPath, "utf8");
    const trimmed = raw.trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }

  const id = ulid();
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await writeFile(idPath, id, { mode: 0o600 });
  return id;
}
