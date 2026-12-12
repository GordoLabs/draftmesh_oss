// Phase 7 (p7-interfaces §4): optional packages of the published bundle load
// through importOptional, and a missing one becomes an error naming the
// package and the install command.

import { describe, expect, it } from "vitest";
import {
  OptionalModuleMissingError,
  importOptional,
  isMissingPackage,
} from "@draftmesh/platform/optional-module";

function nodeError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

describe("isMissingPackage", () => {
  it("matches Node's ESM error naming the package", () => {
    const err = nodeError("ERR_MODULE_NOT_FOUND", "Cannot find package 'pg' imported from /x.mjs");
    expect(isMissingPackage(err, "pg")).toBe(true);
  });

  it("matches a scoped package", () => {
    const err = nodeError("ERR_MODULE_NOT_FOUND", "Cannot find package '@aws-sdk/client-s3' imported from /x.mjs");
    expect(isMissingPackage(err, "@aws-sdk/client-s3")).toBe(true);
  });

  it("matches the CommonJS form, a subpath included", () => {
    expect(isMissingPackage(nodeError("MODULE_NOT_FOUND", "Cannot find module 'pg'\nRequire stack:\n- /x.js"), "pg")).toBe(true);
    expect(isMissingPackage(nodeError("MODULE_NOT_FOUND", "Cannot find module 'pg/lib/client'"), "pg")).toBe(true);
  });

  it("does not match a different package (a broken transitive install)", () => {
    const err = nodeError("ERR_MODULE_NOT_FOUND", "Cannot find package 'pg-pool' imported from /n/pg/lib/index.js");
    expect(isMissingPackage(err, "pg")).toBe(false);
    expect(isMissingPackage(nodeError("MODULE_NOT_FOUND", "Cannot find module 'pg-pool'"), "pg")).toBe(false);
  });

  it("does not match other errors or non-errors", () => {
    expect(isMissingPackage(new TypeError("Cannot find package 'pg'"), "pg")).toBe(false);
    expect(isMissingPackage(nodeError("ENOENT", "Cannot find package 'pg'"), "pg")).toBe(false);
    expect(isMissingPackage({ code: "ERR_MODULE_NOT_FOUND", message: "Cannot find package 'pg'" }, "pg")).toBe(false);
    expect(isMissingPackage("Cannot find package 'pg'", "pg")).toBe(false);
    expect(isMissingPackage(undefined, "pg")).toBe(false);
  });
});

describe("importOptional", () => {
  it("resolves the thunk's value", async () => {
    const mod = { open: () => 1 };
    await expect(importOptional("pg", "the Postgres store", async () => mod)).resolves.toBe(mod);
  });

  it("maps a missing package to OptionalModuleMissingError", async () => {
    const cause = nodeError("ERR_MODULE_NOT_FOUND", "Cannot find package 'pg' imported from /x.mjs");
    const err = await importOptional("pg", "the Postgres store (postgres:// store URLs)", async () => {
      throw cause;
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OptionalModuleMissingError);
    const missing = err as OptionalModuleMissingError;
    expect(missing.code).toBe("optional_module_missing");
    expect(missing.packageName).toBe("pg");
    expect(missing.feature).toBe("the Postgres store (postgres:// store URLs)");
    expect(missing.cause).toBe(cause);
    expect(missing.message).toBe(
      "the Postgres store (postgres:// store URLs) needs the optional package pg, which is not installed. " +
        "Install it beside DraftMesh: npm i -g pg (or npm i pg in the project that runs DraftMesh).",
    );
  });

  it("rethrows other errors unchanged", async () => {
    const transitive = nodeError("ERR_MODULE_NOT_FOUND", "Cannot find package 'pg-pool' imported from /x.mjs");
    await expect(importOptional("pg", "f", async () => { throw transitive; })).rejects.toBe(transitive);
    const boom = new TypeError("boom");
    await expect(importOptional("pg", "f", async () => { throw boom; })).rejects.toBe(boom);
  });

  it("maps a real failed import of an absent package", async () => {
    const name = "dm-not-installed-" + "pkg";
    const err = await importOptional(name, "a test feature", () => import(name)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OptionalModuleMissingError);
    expect((err as Error).message).toContain(`npm i -g ${name}`);
  });
});
