/**
 * Caps on a question's `payload.options` (issue #250, spec D1). The web
 * composer states the same two numbers to the author; these are the ones that
 * are ENFORCED, on every producer — the composer, `ask_question` over MCP, and
 * a hand-rolled POST alike.
 *
 * A module that imports nothing (#1011): the MCP tool registry, which every
 * CLI verb evaluates, reads them from here rather than from marker-ops.ts and
 * its markdown parser. marker-ops.ts re-exports them.
 */
export const QUESTION_OPTIONS_MAX = 8;
export const QUESTION_OPTION_MAX_CHARS = 120;
