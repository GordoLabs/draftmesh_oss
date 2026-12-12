// Shared request-body limits for the workspace routes. The /sync body parsers
// that lived here were deleted with the device wire (#1407 Wave F).

/**
 * Display-name ceiling in JS string length, applied AFTER trimming. Display
 * metadata only (never identity, paths, or the portable .md format —
 * ACCT-002 NFR), so the cap just bounds DB rows/log lines; generous enough
 * for any folder basename.
 */
export const WORKSPACE_NAME_MAX_LENGTH = 200;
