// The workspace root's two views, remembered per workspace for the session
// (#773; this began as epic #406 Phase 3's "Folders | Map" lens).
//
// "folders" is the Folders landing — Waiting on you · Waiting on others ·
// Recently edited · Folders. "map" is the secondary Workspace map view, opened
// from the landing's "Workspace map" button and left with "Close map": the same
// Waiting sections, then the root's inventory as an assistant reads it — every
// folder with its description and count, every top-level document with its
// summary line. Both are views of ONE page, not two destinations (that is why
// the header's Map button became Home). A reader who opened the map usually
// wants it again the next time they come back to that workspace, and a reader
// who never asked for it should never be handed 353 rows.
//
// A plain module-level Map, deliberately, for exactly the reasons
// `doc-mode-memory.ts` spells out: session-scoped state that resets on a full
// reload, never serialized. Keyed by workspace id because the answer is a
// property of the workspace's shape (a five-document workspace reads fine as a
// list; a 353-document one does not), not of the person.

export type LandingLens = "folders" | "map";

/** The lens a workspace opens in when nothing has been chosen for it yet. */
export const DEFAULT_LANDING_LENS: LandingLens = "folders";

const rememberedLenses = new Map<string, LandingLens>();

export function getRememberedLandingLens(ws: string): LandingLens | undefined {
  return rememberedLenses.get(ws);
}

export function rememberLandingLens(ws: string, lens: LandingLens): void {
  rememberedLenses.set(ws, lens);
}

/** Test-only: drop every remembered lens. Never called by the app. */
export function resetLandingLensMemory(): void {
  rememberedLenses.clear();
}
