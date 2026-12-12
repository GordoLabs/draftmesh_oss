// Phase 7 (p7-interfaces §7): the host's literal store-adapter loaders.
//
// A vi.mock factory that throws reaches the importer wrapped in vitest's own
// "error when mocking a module" error, so a missing optional package cannot be
// faked by mocking the adapter. Instead importOptional is spied on: each
// optional loader must name its package and feature, and a missing package
// (Node's own error shape, fed to the real importOptional) must surface as an
// OptionalModuleMissingError. The published bundle's runtime test
// (package-graph-clean.test.ts) proves the same with the packages really absent.

import { afterEach, describe, expect, it, vi } from "vitest";
import * as optional from "@draftmesh/platform/optional-module";
import { OptionalModuleMissingError } from "@draftmesh/platform/optional-module";
import { POSTGRES_STORE_FEATURE, S3_STORE_FEATURE, storeLoaders } from "../../src/oss/store-loaders.js";

vi.mock("@draftmesh/platform/optional-module", async (importOriginal) => {
  const real = await importOriginal<typeof import("@draftmesh/platform/optional-module")>();
  return { ...real, importOptional: vi.fn(real.importOptional) };
});

const importOptionalSpy = vi.mocked(optional.importOptional);

/** Node's error for an import of an absent package. */
function missing(name: string): Error {
  return Object.assign(new Error(`Cannot find package '${name}' imported from /pkg/draftmesh-cli-X.mjs`), {
    code: "ERR_MODULE_NOT_FOUND",
  });
}

afterEach(() => {
  importOptionalSpy.mockClear();
});

describe("storeLoaders", () => {
  it("fs and github resolve their adapter modules", async () => {
    const loaders = storeLoaders();
    expect(typeof (await loaders.fs()).openFsStore).toBe("function");
    expect(typeof (await loaders.github()).openGitHubStore).toBe("function");
    expect(importOptionalSpy).not.toHaveBeenCalled();
  });

  it("s3 and postgres resolve their adapter modules when the optional package is installed", async () => {
    const loaders = storeLoaders();
    expect(typeof (await loaders.s3()).openS3Store).toBe("function");
    expect(typeof (await loaders.postgres()).openPostgresStore).toBe("function");
    expect(importOptionalSpy.mock.calls.map((c) => [c[0], c[1]])).toEqual([
      ["@aws-sdk/client-s3", S3_STORE_FEATURE],
      ["pg", POSTGRES_STORE_FEATURE],
    ]);
    expect(S3_STORE_FEATURE).toBe("the S3 store (s3:// store URLs)");
    expect(POSTGRES_STORE_FEATURE).toBe("the Postgres store (postgres:// store URLs)");
  });

  it.each([
    ["s3", "@aws-sdk/client-s3"],
    ["postgres", "pg"],
  ] as const)("%s rejects with OptionalModuleMissingError naming %s when it is absent", async (kind, pkg) => {
    const real = (await vi.importActual<typeof import("@draftmesh/platform/optional-module")>(
      "@draftmesh/platform/optional-module",
    )).importOptional;
    importOptionalSpy.mockImplementationOnce((name, feature) =>
      real(name, feature, () => Promise.reject(missing(name))),
    );
    const err = await storeLoaders()[kind]().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OptionalModuleMissingError);
    expect((err as OptionalModuleMissingError).packageName).toBe(pkg);
    expect((err as Error).message).toContain(`npm i -g ${pkg}`);
  });
});

describe("the registry keeps a missing optional package's message (E7)", () => {
  it("prepare() rejects with store_unavailable carrying the install hint verbatim", async () => {
    const { createStoreRegistry, StoreUnavailableError } = await import("../../src/oss/store-url.js");
    const os = await import("node:os");
    const gone = new OptionalModuleMissingError("@aws-sdk/client-s3", S3_STORE_FEATURE);
    const registry = createStoreRegistry({
      baseDir: os.tmpdir(),
      installId: "inst",
      env: {},
      loaders: { s3: () => Promise.reject(gone) },
    });
    const err = await registry.prepare("s3://bucket", "(default store)").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(StoreUnavailableError);
    expect((err as InstanceType<typeof StoreUnavailableError>).code).toBe("store_unavailable");
    expect((err as InstanceType<typeof StoreUnavailableError>).reason).toBe("not_installed");
    expect((err as Error).message).toBe(gone.message);
    await registry.close();
  });

  it("any other loader failure keeps the registry's own not-installed message", async () => {
    const { createStoreRegistry } = await import("../../src/oss/store-url.js");
    const os = await import("node:os");
    const registry = createStoreRegistry({
      baseDir: os.tmpdir(),
      installId: "inst",
      env: {},
      loaders: { s3: () => Promise.reject(new Error("boom")) },
    });
    await expect(registry.prepare("s3://bucket", "(default store)")).rejects.toThrow(
      'Store "s3:" needs the @draftmesh/store-s3 package, which is not installed in this build.',
    );
    await registry.close();
  });
});
