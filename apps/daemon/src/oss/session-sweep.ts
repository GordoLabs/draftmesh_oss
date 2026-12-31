// Deletes what has expired in the MetaStore, for as long as a server runs.

import type { MetaStore } from "@draftmesh/platform/meta/meta-store";

/** How often expired browser sessions are deleted from the MetaStore. */
export const SESSION_SWEEP_INTERVAL_MS = 60 * 60 * 1000;

export interface SessionSweep {
  /** The boot sweep; resolves (never rejects) once it has run. */
  readonly initial: Promise<void>;
  stop(): void;
}

/**
 * Delete expired sessions, app connections and password resets once now and then every `intervalMs` on an unref'd timer (it never keeps
 * the process alive). Every run is best effort: a failure is logged, never thrown, so neither boot
 * nor a later tick (even one racing `meta.close()`) can fail or crash the server.
 */
export function startSessionSweep(
  meta: MetaStore,
  opts: { intervalMs?: number; log(line: string): void; now?: () => number },
): SessionSweep {
  const now = opts.now ?? Date.now;
  let stopped = false;
  const run = async (): Promise<void> => {
    if (stopped) return;
    try {
      await meta.sessions.deleteExpired(now());
      await meta.oauthGrants.deleteExpired(now());
      await meta.passwordResets.deleteExpired(now());
    } catch (err) {
      if (!stopped) opts.log(`Could not delete expired sessions and app connections: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const initial = run();
  const timer = setInterval(() => void run(), opts.intervalMs ?? SESSION_SWEEP_INTERVAL_MS);
  timer.unref();
  return {
    initial,
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
