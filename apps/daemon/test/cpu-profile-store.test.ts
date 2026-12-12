/**
 * The read half of the profiles door (issue #236): what `GET
 * /v1/diagnostics/profiles[/{name}]` answers from. A real temp directory
 * throughout — the properties under test are about names and files.
 */
import * as os from "node:os";
import * as path from "node:path";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createCpuProfileStore } from "../src/obs/cpu-profile-store.js";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "dm-cpu-profile-store-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const NEWER = "cpu-2026-09-06T12-34-56-789Z-watchdog.cpuprofile";
const OLDER = "cpu-2026-09-05T01-02-03-004Z-signal.cpuprofile";
const LEGACY = "cpu-2026-09-04T00-00-00-000Z.cpuprofile";

describe("cpu profile store", () => {
  it("an absent directory is an empty listing, not an error", async () => {
    const store = createCpuProfileStore({ dir: path.join(dir, "never-created") });
    expect(await store.list()).toEqual([]);
    expect(await store.open(NEWER)).toBeNull();
  });

  it("lists only profile-named files, newest first, with size, trigger and capture time", async () => {
    await writeFile(path.join(dir, OLDER), "{}");
    await writeFile(path.join(dir, NEWER), '{"nodes":[]}');
    await writeFile(path.join(dir, LEGACY), "{}");
    await writeFile(path.join(dir, "notes.txt"), "not a profile");
    await writeFile(path.join(dir, "cpu-in-progress.cpuprofile.tmp"), "");
    await mkdir(path.join(dir, "cpu-2026-09-07T00-00-00-000Z-watchdog.cpuprofile"));

    const store = createCpuProfileStore({ dir });
    const listing = await store.list();

    expect(listing.map((p) => p.name)).toEqual([NEWER, OLDER, LEGACY]);
    expect(listing[0]).toEqual({
      name: NEWER,
      size_bytes: '{"nodes":[]}'.length,
      trigger: "watchdog",
      captured_at: "2026-09-06T12:34:56.789Z",
    });
    expect(listing[1]?.trigger).toBe("signal");
    expect(listing[2]).toMatchObject({ trigger: "unknown", captured_at: "2026-09-04T00:00:00.000Z" });
  });

  it("falls back to the file's mtime when the name's stamp is not a real instant", async () => {
    const odd = "cpu-2026-13-40T99-99-99-999Z-watchdog.cpuprofile";
    await writeFile(path.join(dir, odd), "{}");
    const mtime = new Date("2026-01-02T03:04:05.000Z");
    await utimes(path.join(dir, odd), mtime, mtime);

    const [only] = await createCpuProfileStore({ dir }).list();
    expect(only?.captured_at).toBe(mtime.toISOString());
  });

  it("open() resolves a known name and refuses anything that is not a profile name", async () => {
    await writeFile(path.join(dir, NEWER), '{"nodes":[]}');
    await writeFile(path.join(dir, "secret.txt"), "not for the door");
    const store = createCpuProfileStore({ dir });

    expect(await store.open(NEWER)).toEqual({ path: path.join(dir, NEWER), sizeBytes: '{"nodes":[]}'.length });
    expect(await store.open(OLDER)).toBeNull();
    expect(await store.open("secret.txt")).toBeNull();
    expect(await store.open("../secret.txt")).toBeNull();
    expect(await store.open(`../${path.basename(dir)}/${NEWER}`)).toBeNull();
    expect(await store.open("")).toBeNull();
  });

  it("an unreadable directory throws rather than reading as 'no profiles'", async () => {
    // A FILE where the directory should be: readdir fails with ENOTDIR.
    const notADir = path.join(dir, "profiles");
    await writeFile(notADir, "");
    await expect(createCpuProfileStore({ dir: notADir }).list()).rejects.toThrow();
  });
});
