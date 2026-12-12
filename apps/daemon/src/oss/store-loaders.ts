// ---------------------------------------------------------------------------
// Literal store-adapter loaders for the host (Phase 7, p7-interfaces §7).
//
// The registry's default loaders use non-literal `import()` specifiers, which
// a bundle cannot follow: the published package would ship without any store
// adapter. These loaders name each adapter with a string literal so esbuild
// bundles it into its own lazily-loaded chunk. The S3 and Postgres adapters
// statically import an OPTIONAL package (@aws-sdk/client-s3, pg); a missing
// one becomes an `OptionalModuleMissingError` naming the package to install.
//
// Specifiers are fixed strings: never build one from config or request input.
// ---------------------------------------------------------------------------

import { importOptional } from "@draftmesh/platform/optional-module";
import type { StoreLoaders } from "./store-url.js";

export const S3_STORE_FEATURE = "the S3 store (s3:// store URLs)";
export const POSTGRES_STORE_FEATURE = "the Postgres store (postgres:// store URLs)";

export function storeLoaders(): StoreLoaders {
  return {
    fs: () => import("@draftmesh/store-fs"),
    github: () => import("@draftmesh/store-github"),
    s3: () => importOptional("@aws-sdk/client-s3", S3_STORE_FEATURE, () => import("@draftmesh/store-s3")),
    postgres: () => importOptional("pg", POSTGRES_STORE_FEATURE, () => import("@draftmesh/store-postgres")),
  };
}
