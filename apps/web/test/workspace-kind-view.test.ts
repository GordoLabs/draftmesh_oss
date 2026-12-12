// workspace-kind-view on the OSS server: memory is not a kind it offers.
// Contracts still lists it, so the exhaustive records keep an entry (a row
// that says `memory` never renders blank), but no create card, filter chip or
// adoption hint offers it.

import { describe, expect, it } from "vitest";
import { WORKSPACE_KINDS } from "@draftmesh/contracts";
import {
  CHOOSABLE_WORKSPACE_KINDS,
  KIND_CARDS,
  KIND_FILTER_ORDER,
  WORKSPACE_KIND_GLYPHS,
  adoptionHint,
  kindFilterChips,
  kindGlyph,
  kindWord,
} from "../src/workspaces/workspace-kind-view";

describe("workspace-kind-view without the memory kind", () => {
  it("keeps a glyph and word for every contracts kind, each glyph distinct", () => {
    expect(kindGlyph("memory")).not.toBe("");
    expect(kindWord("memory")).toBe("Memory");
    const glyphs = WORKSPACE_KINDS.map((k) => WORKSPACE_KIND_GLYPHS[k]);
    expect(new Set(glyphs).size).toBe(WORKSPACE_KINDS.length);
  });

  it("offers only the four choosable kinds", () => {
    expect(CHOOSABLE_WORKSPACE_KINDS).toEqual(["project", "skill", "dashboard", "prototype"]);
  });

  it("offers no Memory filter chip", () => {
    expect(KIND_FILTER_ORDER).toEqual(["all", "project", "skill", "dashboard", "prototype", "untyped"]);
    expect(kindFilterChips(["memory", "project", null]).some((c) => c.value === "memory")).toBe(false);
  });

  it("offers no Memory create card", () => {
    expect(KIND_CARDS.map((c) => c.kind)).toEqual(["project", "skill", "dashboard", "prototype"]);
  });

  it("a memory-shaped untyped folder gets no adoption hint", () => {
    expect(adoptionHint("memory", null)).toBeNull();
    expect(adoptionHint("skill", null)).toEqual({ lead: "Looks like a skill", choices: ["skill"] });
  });
});
