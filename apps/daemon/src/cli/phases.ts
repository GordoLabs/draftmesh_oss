// ---------------------------------------------------------------------------
// Per-phase wall clock for one CLI invocation (#1011).
//
// `DRAFTMESH_CLI_PHASES=1` makes the CLI print one line to stderr as it exits:
//
//   draftmesh-phases {"entry":31.2,"modules":44.0,"record":47.9,...}
//
// Each value is milliseconds since this process started (performance.now()'s
// origin), so the first mark already carries Node's own boot and the light
// entry's evaluation. scripts/harness-bench.mjs reads the line to print the
// per-phase split for a doc verb, which pins the number per release.
//
// Statically imported by dispatch.ts, so it must stay tiny and import nothing.
// With the variable unset every mark is a no-op and nothing is printed.
// ---------------------------------------------------------------------------

export const CLI_PHASES_ENV = "DRAFTMESH_CLI_PHASES";
export const CLI_PHASES_PREFIX = "draftmesh-phases ";

let marks: Record<string, number> | null = null;

/** Start recording when the variable asks for it; idempotent. */
export function enablePhaseTiming(env: NodeJS.ProcessEnv): void {
  if (marks !== null || env[CLI_PHASES_ENV] !== "1") return;
  marks = {};
  process.once("exit", () => {
    markPhase("exit");
    if (marks !== null) process.stderr.write(`${CLI_PHASES_PREFIX}${JSON.stringify(marks)}\n`);
  });
}

/** Record that `phase` has just finished. The first mark of a name wins. */
export function markPhase(phase: string): void {
  if (marks === null || phase in marks) return;
  marks[phase] = Math.round(performance.now() * 10) / 10;
}
