/** The idle window after the last keystroke before an automatic save. */
export const AUTOSAVE_IDLE_MS = 1_500;
/** The continuous-typing cap while a foreign edit is recent. */
export const FAST_AUTOSAVE_MAX_WAIT_MS = 10_000;
export const CLOUD_AUTOSAVE_FLOOR_MS = 60_000;
export const FOREIGN_EDIT_FALLBACK_MS = 5 * 60_000;

export interface AutosaveTiming {
  now: number;
  lastEditAt: number;
  firstUnsavedEditAt: number;
  lastSaveStartedAt: number | null;
  foreignChangeAt: number | null;
}

/**
 * Return the delay until the next automatic save. Explicit and lifecycle saves
 * bypass this scheduler. The cloud floor bounds both the commit rate and the
 * age of the oldest unsaved edit; a recently observed foreign edit restores
 * the fast cadence so collaboration does not needlessly increase conflicts.
 */
export function nextAutosaveDelay(timing: AutosaveTiming): number {
  const foreignEditIsRecent =
    timing.foreignChangeAt !== null &&
    timing.now >= timing.foreignChangeAt &&
    timing.now - timing.foreignChangeAt < FOREIGN_EDIT_FALLBACK_MS;
  const useCloudFloor = !foreignEditIsRecent;
  const idleAt = timing.lastEditAt + AUTOSAVE_IDLE_MS;
  const latestAt = timing.firstUnsavedEditAt +
    (useCloudFloor ? CLOUD_AUTOSAVE_FLOOR_MS : FAST_AUTOSAVE_MAX_WAIT_MS);
  const floorAt = useCloudFloor && timing.lastSaveStartedAt !== null
    ? timing.lastSaveStartedAt + CLOUD_AUTOSAVE_FLOOR_MS
    : Number.NEGATIVE_INFINITY;
  return Math.max(0, Math.min(Math.max(idleAt, floorAt), latestAt) - timing.now);
}
