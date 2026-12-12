// Phase 7 (p7-interfaces §4, §12 E13): auth.provider workos with the optional @workos-inc/node absent
// refuses the boot with the OptionalModuleMissingError install hint and exit 2. Before the fix the
// server logged the raw "Cannot find package" line, printed the owner setup link anyway and kept
// running, and that link dead-ended on "could not reach WorkOS".
//
// The package is installed in this workspace, so its absence is simulated the way
// optional-feature-routes.test.ts does it: importOptional is real except for the names in `absent`.
import { mkdtemp, rm } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runStartCli } from "../../src/oss/start.js";

const absent = new Set<string>();
vi.mock("@draftmesh/platform/optional-module", async (importOriginal) => {
  const real = await importOriginal<typeof import("@draftmesh/platform/optional-module")>();
  return {
    ...real,
    importOptional: async <T,>(name: string, feature: string, load: () => Promise<T>): Promise<T> => {
      if (absent.has(name)) throw new real.OptionalModuleMissingError(name, feature);
      return real.importOptional(name, feature, load);
    },
  };
});

let cwd: string;
beforeEach(async () => {
  cwd = await mkdtemp(path.join(os.tmpdir(), "dm-workos-missing-"));
});
afterEach(async () => {
  absent.clear();
  await rm(cwd, { recursive: true, force: true });
});

describe("draftmesh start: auth.provider workos without @workos-inc/node", () => {
  it("exits 2 with the install hint and never prints the owner setup link", async () => {
    absent.add("@workos-inc/node");
    const out: string[] = [];
    const err: string[] = [];
    const code = await runStartCli([], {
      cwd,
      env: {
        DRAFTMESH_PORT: "0",
        DRAFTMESH_STORE: "temp:",
        DRAFTMESH_AUTH_PROVIDER: "workos",
        DRAFTMESH_WORKOS_CLIENT_ID: "client_test123",
        DRAFTMESH_WORKOS_API_KEY: "sk_test_abc",
      },
      log: (line) => out.push(line),
      error: (line) => err.push(line),
      // Were the boot to succeed (the bug), stop at once so the test fails on the exit code, not a hang.
      waitForStop: () => Promise.resolve(),
    });
    expect(code).toBe(2);
    const stderr = err.join("\n");
    expect(stderr).toContain("npm i -g @workos-inc/node");
    expect(stderr).toContain("WorkOS sign-in");
    expect(stderr).not.toContain("sk_test_abc");
    const stdout = out.join("\n");
    expect(stdout).not.toContain("has no owner yet");
    expect(stdout).not.toContain("DraftMesh is running at");
  });
});
