// ---------------------------------------------------------------------------
// The head_moved re-run (wave D, specs/version-store-design.md D4; #1407).
//
// FOR `head_moved` ONLY. A write judged against the WHOLE tree — a create
// (the case/accent fold, the file/folder collision), an import (create or
// overwrite, path by path) — commits with `expectedHead`, so ANY commit that
// lands in its window refuses it, including one to an unrelated document. With
// no re-run, a create in a busy workspace answered "This document changed
// since you loaded it" for a change the user never made, and an import (whose
// window spans every blob upload) might never land at all. So BackendDocStore
// re-runs such a section: re-read the tip, re-decide every whole-tree check,
// recompute the expectations, commit again — until it lands, its own checks
// refuse it (path_refused, base_required, quota), or the budget runs out.
//
// `document_moved` is NEVER re-run. A moved document IS the staleness the
// per-document gate reports, and re-running would silently land a write over
// bytes its caller never saw. This helper rethrows every error whose code is
// not `head_moved` on the first sight, so that holds by construction — and
// since an EDIT never passes `expectedHead`, it can never be re-run at all.
// The guest write sites never pass `expectedHead` either, so they do not use
// this.
// ---------------------------------------------------------------------------

import { isHeadMoved } from "@draftmesh/engine/version/backend";

/** The default wall-time budget a whole-tree write may spend re-running on head_moved. */
export const DEFAULT_HEAD_MOVED_RETRY_BUDGET_MS = 15_000;

/**
 * A hard bound on attempts whatever the budget, so a clock that never
 * advances (a frozen test clock, a pathological host) cannot spin forever.
 */
export const HEAD_MOVED_MAX_ATTEMPTS = 1000;

export interface HeadMovedRetryOptions {
  /** Wall time, from the first attempt, after which a head_moved is final. */
  budgetMs: number;
  /** Called once per re-run, before it starts (the metric). */
  onRetry?: () => void;
  /** Injection seams for tests; default to the real clock, timer and RNG. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

/** What the loop spent — readable even when it throws (the caller's phase). */
export interface HeadMovedRetryStats {
  retries: number;
  sleptMs: number;
}

/**
 * The jittered backoff before re-run `n` (0-based): 5–25 ms first, the window
 * doubling each time with its ceiling capped at 100 ms and its floor at 20 ms,
 * so the jitter never collapses to a fixed wait — short, because the refusing commit
 * has already landed and the next attempt usually lands on top of it; jittered,
 * so two whole-tree writers refused by each other's peers do not re-collide in
 * lockstep.
 */
export function headMovedBackoffMs(n: number, random: () => number = Math.random): number {
  const scale = 2 ** Math.min(n, 10);
  const ceiling = Math.min(100, 25 * scale);
  const floor = Math.min(20, 5 * scale);
  return floor + random() * (ceiling - floor);
}

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Run `attempt`; while it throws `head_moved` and the budget allows, sleep a
 * jittered backoff and run it again. Any other error — `document_moved`
 * above all — propagates from the attempt that threw it, never re-run. When
 * the budget (or the attempt bound) runs out, the LAST head_moved error is
 * rethrown, so the caller answers it as it would an un-retried one.
 *
 * `attempt` must be a whole critical section: everything it decides is
 * re-read on each call, and nothing it queued on a refused call may survive
 * (the caller drops its deferred list per attempt).
 */
export async function retryOnHeadMoved<T>(
  attempt: () => Promise<T>,
  opts: HeadMovedRetryOptions,
  stats: HeadMovedRetryStats
): Promise<T> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? realSleep;
  const random = opts.random ?? Math.random;
  // The budget clock starts at the FIRST refusal, not the first attempt: a
  // large import's first attempt seals and uploads every blob and can alone
  // outlast the budget, yet its re-run is nearly free (every blob is a has()
  // hit) — so every refused write gets at least one re-run (round-5 verify).
  let start: number | null = null;
  for (let n = 0; ; n++) {
    try {
      return await attempt();
    } catch (err) {
      if (!isHeadMoved(err)) throw err;
      if (n + 1 >= HEAD_MOVED_MAX_ATTEMPTS) throw err;
      const delay = headMovedBackoffMs(n, random);
      if (start === null) start = now();
      else if (now() - start + delay > opts.budgetMs) throw err;
      await sleep(delay);
      stats.sleptMs += delay;
      stats.retries += 1;
      opts.onRetry?.();
    }
  }
}
