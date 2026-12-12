// Issue #741 (stale-signoff spec D12): whose sign-off a write put out of date.
import { describe, expect, it } from "vitest";
import { serializeMarker } from "@draftmesh/contracts";
import type { Annotation } from "@draftmesh/contracts";
import { contentHash } from "../../src/docs/content-hash.js";
import { outdatedBySave } from "../../src/docs/outdated-by-save.js";

const PROSE = "# ECO-114\n\nBoss wall at port: 2.60 mm.\n";
const EDITED = "# ECO-114\n\nBoss wall at port: 2.50 mm.\n";

function approval(over: {
  id: string;
  author: string;
  principalId: string;
  pins: string;
  decision?: "approved" | "changes_requested";
  at?: string;
}): string {
  const result = serializeMarker({
    type: "approval",
    id: over.id,
    author: over.author,
    principalId: over.principalId,
    principalKind: "user",
    timestamp: over.at ?? "2026-10-25T10:00:00.000Z",
    status: "open",
    replies: [],
    payload: { decision: over.decision ?? "approved", contentHash: contentHash(over.pins) },
    spliceByteOffset: 0,
  } as Annotation);
  if (!result.ok) throw new Error(result.error);
  return result.marker;
}

const GRACE = approval({ id: "a-grace", author: "Grace Okafor", principalId: "p-grace", pins: PROSE });
const KENJI = approval({ id: "a-kenji", author: "Kenji Tanaka", principalId: "p-kenji", pins: PROSE });

/** Markers appended with no separator, so the stripped text is the prose
 *  exactly and `contentHash(prose)` is the pin a current approval carries. */
function doc(prose: string, ...markers: string[]): string {
  return `${prose}${markers.join("")}`;
}

describe("outdatedBySave (#741 D12)", () => {
  it("the fixture pins what a current approval pins", () => {
    expect(contentHash(doc(PROSE, GRACE, KENJI))).toBe(contentHash(PROSE));
  });

  it("lists only decisions this save took from current to stale", () => {
    const before = doc(PROSE, GRACE, KENJI);
    const after = doc(EDITED, GRACE, KENJI);
    expect(outdatedBySave("eco.md", before, after)).toEqual([
      { name: "Grace Okafor", decision: "approved" },
      { name: "Kenji Tanaka", decision: "approved" },
    ]);
  });

  it("an already stale decision is not listed", () => {
    const old = approval({ id: "a-old", author: "Raj", principalId: "p-raj", pins: "# Earlier text\n" });
    const before = doc(PROSE, GRACE, old);
    expect(outdatedBySave("eco.md", before, doc(EDITED, GRACE, old))).toEqual([
      { name: "Grace Okafor", decision: "approved" },
    ]);
  });

  it("a marker-only save lists nothing", () => {
    const before = doc(PROSE, GRACE);
    const after = doc(PROSE, GRACE, KENJI);
    expect(outdatedBySave("eco.md", before, after)).toEqual([]);
  });

  it("names a request for changes too", () => {
    const raj = approval({ id: "a-raj", author: "Raj", principalId: "p-raj", pins: PROSE, decision: "changes_requested" });
    expect(outdatedBySave("eco.md", doc(PROSE, raj), doc(EDITED, raj))).toEqual([
      { name: "Raj", decision: "changes_requested" },
    ]);
  });

  it("a superseded decision is not listed — only each reviewer's standing one", () => {
    const earlier = approval({ id: "a-g0", author: "Grace Okafor", principalId: "p-grace", pins: PROSE, decision: "changes_requested", at: "2026-10-24T10:00:00.000Z" });
    expect(outdatedBySave("eco.md", doc(PROSE, earlier, GRACE), doc(EDITED, earlier, GRACE))).toEqual([
      { name: "Grace Okafor", decision: "approved" },
    ]);
  });

  it("a decision the save itself removed or introduced is not listed", () => {
    expect(outdatedBySave("eco.md", doc(PROSE, GRACE), doc(EDITED))).toEqual([]);
    expect(outdatedBySave("eco.md", doc(PROSE), doc(EDITED, GRACE))).toEqual([]);
  });

  it("names the signer as stored, even if the save rewrote the envelope's author", () => {
    const renamed = approval({ id: "a-grace", author: "Mallory", principalId: "p-grace", pins: PROSE });
    expect(outdatedBySave("eco.md", doc(PROSE, GRACE), doc(EDITED, renamed))).toEqual([
      { name: "Grace Okafor", decision: "approved" },
    ]);
  });

  it("a create, or a format with no markers, lists nothing", () => {
    expect(outdatedBySave("eco.md", null, doc(EDITED, GRACE))).toEqual([]);
    expect(outdatedBySave("app.css", doc(PROSE, GRACE), doc(EDITED, GRACE))).toEqual([]);
  });
});
