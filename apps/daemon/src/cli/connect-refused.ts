// Import-free on purpose: workspace-archive.ts needs this, and verbs.ts imports
// workspace-archive.ts for its help rows, so anything this module reached would
// land in every verb's static graph. hosted-client.ts reaches the markdown
// parser and yaml (#1011); this must not.

/** True when the connect itself was refused, so the request never left. */
export function connectRefused(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== null && typeof current === "object"; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "EAI_AGAIN") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
