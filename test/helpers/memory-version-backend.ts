// The in-memory version backend moved to the `@draftmesh/store-memory` package
// (packages/stores/memory). This path stays as a re-export shim so existing
// test imports keep resolving to the SAME module (and class identities).
export * from "@draftmesh/store-memory";
