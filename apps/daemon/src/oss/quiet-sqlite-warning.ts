// Side-effect module: drop node:sqlite's ExperimentalWarning (Node < 25.7 prints it the first time
// `node:sqlite` loads), and nothing else. The MetaStore runs on node:sqlite, so without this every
// `draftmesh start` / `draftmesh agent add` would open with an alarming warning on stderr.
//
// ESM evaluates a module's static imports before its body, and the `node:sqlite` builtin can warn
// as soon as it is linked. So the entry points load this module FIRST and reach the modules that
// import node:sqlite only afterwards (main.ts and cli/dispatch.ts do that with a dynamic import).
// Idempotent: a process-wide flag makes a second evaluation (a second bundle chunk) a no-op.

const INSTALLED = Symbol.for("draftmesh.quietSqliteWarning");

function warningName(warning: unknown, rest: readonly unknown[]): string | undefined {
  if (warning instanceof Error) return warning.name;
  const second = rest[0];
  if (typeof second === "string") return second;
  if (typeof second === "object" && second !== null) {
    const type = (second as { type?: unknown }).type;
    if (typeof type === "string") return type;
  }
  return undefined;
}

function warningMessage(warning: unknown): string {
  if (warning instanceof Error) return warning.message;
  return typeof warning === "string" ? warning : "";
}

/** True only for the SQLite ExperimentalWarning. */
export function isSqliteExperimentalWarning(warning: unknown, ...rest: unknown[]): boolean {
  return warningName(warning, rest) === "ExperimentalWarning" && /sqlite/i.test(warningMessage(warning));
}

const flags = process as unknown as Record<symbol, boolean | undefined>;
if (flags[INSTALLED] !== true) {
  flags[INSTALLED] = true;
  const original = process.emitWarning.bind(process) as (warning: string | Error, ...rest: unknown[]) => void;
  const filtered = (warning: string | Error, ...rest: unknown[]): void => {
    if (isSqliteExperimentalWarning(warning, ...rest)) return;
    original(warning, ...rest);
  };
  process.emitWarning = filtered as typeof process.emitWarning;
}
