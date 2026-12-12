// apiVersion compatibility policy: a min-supported floor plus a ceiling at
// the version this UI was built against. The daemon's `apiVersion` is an
// integer string ("1"); the UI accepts MIN..MAX inclusive. A daemon older than
// the floor OR newer than the ceiling is a version mismatch and routes to the
// upgrade-needed state — never silently broken.

/** Oldest daemon apiVersion this UI still supports (inclusive floor). */
export const MIN_SUPPORTED_API_VERSION = 1;

/** Daemon apiVersion this UI was built against (inclusive ceiling). */
export const MAX_SUPPORTED_API_VERSION = 1;

/** True iff the daemon-reported apiVersion is within the supported range. */
export function isCompatibleApiVersion(apiVersion: string): boolean {
  if (!/^\d+$/.test(apiVersion)) return false;
  const v = Number(apiVersion);
  return v >= MIN_SUPPORTED_API_VERSION && v <= MAX_SUPPORTED_API_VERSION;
}
