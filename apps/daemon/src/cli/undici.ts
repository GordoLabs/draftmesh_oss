// ---------------------------------------------------------------------------
// The one way the CLI loads undici (#1030).
//
// undici is ~1 MB and ~35 ms to evaluate, so the CLI loads it only on a
// proxy-configured route (#998, #1001), with a dynamic import. That import
// answers differently in the two places the CLI runs:
//
//   - from source (tsx, the tests), Node's CommonJS interop gives a namespace
//     with the named exports (`Agent`, `ProxyAgent`, `fetch`) AND `default`;
//   - in the published bundle, esbuild's code splitting turns a dynamic import
//     of a CommonJS package into a chunk whose ONLY export is `default`.
//
// Destructuring the named exports therefore worked in every test and failed
// in every install: `new Agent(...)` threw "is not a constructor", the daemon
// probe swallowed it as "not up yet", and each verb spun for the five-minute
// startup budget whenever HTTPS_PROXY was set. `default` is module.exports in
// both, so it is what this reads, whenever it carries undici's members (a
// future ESM undici's `default` may not; then the namespace does).
// ---------------------------------------------------------------------------

export type Undici = typeof import("undici");

let loading: Promise<Undici> | null = null;

/** undici's exports, from source or from the bundle; loaded once per process. */
export function loadUndici(): Promise<Undici> {
  return (loading ??= import("undici").then((namespace) => {
    const fallback = (namespace as unknown as { default?: Partial<Undici> }).default;
    return typeof fallback?.Agent === "function" ? (fallback as Undici) : namespace;
  }));
}
