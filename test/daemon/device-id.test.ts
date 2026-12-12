import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { readFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveDeviceId } from "@draftmesh/daemon/host/device-id";

describe("resolveDeviceId", () => {
  it("returns a non-empty string and creates the device-id file on first call", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "dm-devid-"));
    const id = await resolveDeviceId(stateDir);

    expect(typeof id).toBe("string");
    expect(id.length).toBeGreaterThan(0);

    const written = await readFile(join(stateDir, "device-id"), "utf8");
    expect(written.trim()).toBe(id);
  });

  it("returns the same value on a second call (stability)", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "dm-devid-"));
    const id1 = await resolveDeviceId(stateDir);
    const id2 = await resolveDeviceId(stateDir);
    expect(id2).toBe(id1);
  });

  it("reads back a pre-seeded device-id file verbatim (after trim)", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "dm-devid-"));
    const expected = "pre-seeded-id-abc123";
    writeFileSync(join(stateDir, "device-id"), `  ${expected}  \n`);

    const id = await resolveDeviceId(stateDir);
    expect(id).toBe(expected);
  });
});
