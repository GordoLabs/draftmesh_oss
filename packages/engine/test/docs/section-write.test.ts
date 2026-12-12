import { describe, expect, it } from "vitest";
import {
  findCommentRegions,
  parseMarkers,
  resolveAnchor,
  serializeMarker,
  type Annotation,
} from "@draftmesh/contracts";
import { planSectionWrite, planWholeSaveMarkerPreservation } from "../../src/docs/section-write.js";

function envelope(input: {
  id: string;
  type?: "comment" | "approval" | "approval_request";
  anchor?: string;
  text?: string;
}): string {
  const type = input.type ?? "comment";
  const annotation: Annotation = {
    type,
    id: input.id,
    author: "Teammate",
    principalId: "user-1",
    principalKind: "user",
    timestamp: "2026-10-04T00:00:00.000Z",
    ...(input.anchor === undefined ? {} : { anchor: input.anchor }),
    status: "open",
    replies: [],
    payload:
      type === "approval"
        ? { decision: "approved", contentHash: "sha256:old", versionId: "v-old" }
        : type === "approval_request"
          ? { contentHash: "sha256:old", versionId: "v-old" }
          : { text: input.text ?? "Review this" },
    spliceByteOffset: 0,
  };
  const result = serializeMarker(annotation);
  if (!result.ok) throw new Error(result.error);
  return result.marker;
}

function replace(currentContent: string, content: string, section = "target", baseContent = currentContent) {
  return planSectionWrite({
    path: "doc.md",
    currentContent,
    baseContent,
    section,
    content,
    append: false,
  });
}

describe("planWholeSaveMarkerPreservation", () => {
  const marker = envelope({ id: "c-keep", anchor: "Alpha sentence." });
  const current = `# Doc\n\nAlpha sentence.\n\n${marker}\n`;

  it("allows prose edits when every existing envelope is byte-identical", () => {
    expect(planWholeSaveMarkerPreservation(current, current.replace("# Doc", "# Updated"))).toEqual({ ok: true });
  });

  it("refuses a removed or changed existing envelope", () => {
    // #1244: the refusal names the envelope the submission dropped or changed.
    expect(planWholeSaveMarkerPreservation(current, current.replace(marker, ""))).toEqual({ ok: false, missing: ["c-keep"] });
    expect(planWholeSaveMarkerPreservation(current, current.replace("Review this", "Changed"))).toEqual({ ok: false, missing: ["c-keep"] });
    expect(planWholeSaveMarkerPreservation(current, `${current}${marker}\n`)).toEqual({ ok: false });
  });

  it("fails closed when the current marker inventory is ambiguous", () => {
    expect(planWholeSaveMarkerPreservation(`${current}${marker}\n`, current)).toEqual({ ok: false });
  });
});

describe("planSectionWrite", () => {
  it("replaces a section including nested subsections and keeps the next heading separate", () => {
    const current = "# Doc\n\n## Target\nold\n\n### Nested\nold nested\n\n## Next\nkeep\n";
    const result = replace(current, "## Target\nnew\n### New nested\nnew nested");
    expect(result).toEqual({
      ok: true,
      content: "# Doc\n\n## Target\nnew\n### New nested\nnew nested\n## Next\nkeep\n",
      carriedMarkers: 0,
    });
  });

  it("allows another section to change but refuses any stale change to the selected span", () => {
    const base = "# Doc\n\n## Target\nsame\n\n## Other\nold\n";
    const current = "# Doc\n\n## Target\nsame\n\n## Other\nnew\n";
    expect(replace(current, "## Target\nupdated\n", "target", base)).toMatchObject({ ok: true });
    const stale = base.replace("same", "changed");
    // #1582: flagged as a real move, so the door names the version now.
    expect(replace(stale, "## Target\nupdated\n", "target", base)).toEqual({
      ok: false,
      code: "precondition_failed",
      moved: true,
    });
  });

  // #1582: two headings with the same text is the document's own shape, not
  // a move — strict equality pins that no `moved` flag rides these refusals.
  it("requires a unique selected heading in both base and current for replace and append", () => {
    const duplicate = "## Same\nbody\n\n## Same\nbody\n";
    expect(replace(duplicate, "## Same\nnew\n", "same")).toEqual({
      ok: false,
      code: "precondition_failed",
    });
    expect(planSectionWrite({
      path: "doc.md",
      currentContent: duplicate,
      baseContent: duplicate,
      section: "same",
      content: "more",
      append: true,
    })).toEqual({ ok: false, code: "precondition_failed" });
  });

  it("appends to a last section before trailing approval and sign-off envelopes", () => {
    const approval = envelope({ id: "a-1", type: "approval" });
    const request = envelope({ id: "r-1", type: "approval_request" });
    const current = `## Target\nbody\n\n${approval}\n${request}\n`;
    const result = planSectionWrite({
      path: "doc.md",
      currentContent: current,
      baseContent: current,
      section: "target",
      content: "added",
      append: true,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.content.indexOf("added")).toBeLessThan(result.content.indexOf(approval));
    expect(result.content).toContain("body\n\nadded\n\n");
  });

  it("document append preserves existing bytes and lands before trailing decisions", () => {
    const approval = envelope({ id: "a-1", type: "approval" });
    const current = `# Doc\n\nbody\n\n${approval}\n`;
    const result = planSectionWrite({
      path: "doc.md",
      currentContent: current,
      baseContent: "stale unrelated bytes",
      content: "appended",
      append: true,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.content).toContain("# Doc\n\nbody\n\nappended\n\n");
    expect(result.content.endsWith(`${approval}\n`)).toBe(true);
  });

  it("appends after an anchored marker so repeated prose cannot retarget it", () => {
    const comment = envelope({ id: "c-repeat", anchor: "repeat" });
    const current = `## Target\nrepeat\n${comment}\n\n## Next\nkeep\n`;
    const beforeMarker = parseMarkers(current).annotations.find((marker) => marker.id === "c-repeat");
    expect(beforeMarker).toBeDefined();
    if (beforeMarker === undefined) return;
    const before = resolveAnchor(current, "repeat", findCommentRegions(current), {
      minSurvivingFraction: 1,
      nearOffset: beforeMarker.spliceByteOffset,
    });

    const result = planSectionWrite({
      path: "doc.md",
      currentContent: current,
      baseContent: current,
      section: "target",
      content: "repeat",
      append: true,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const afterMarker = parseMarkers(result.content).annotations.find((marker) => marker.id === "c-repeat");
    expect(afterMarker).toBeDefined();
    if (afterMarker === undefined) return;
    const after = resolveAnchor(result.content, "repeat", findCommentRegions(result.content), {
      minSurvivingFraction: 1,
      nearOffset: afterMarker.spliceByteOffset,
    });
    expect(result.content.indexOf(comment)).toBeLessThan(result.content.lastIndexOf("repeat"));
    expect(after.offset).toBe(before.offset);
  });

  it("re-splices a missing anchored marker verbatim after its unique quote", () => {
    const comment = envelope({ id: "c-1", anchor: "keep this sentence" });
    const current = `## Target\nkeep this sentence\n${comment}\n\n## Next\nkeep\n`;
    const result = replace(current, "## Target\nkeep this sentence updated\n");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.carriedMarkers).toBe(1);
    expect(result.content).toContain(comment);
    expect(result.content.indexOf(comment)).toBeGreaterThan(result.content.indexOf("keep this sentence"));
  });

  it("uses list-safe marker placement when carrying a whole-item comment", () => {
    const comment = envelope({ id: "c-list", anchor: "- first item" });
    const current = `## Target\n- first item\n- second item\n${comment}\n\n## Next\nkeep\n`;
    const result = replace(current, "## Target\n- first item\n- second item\n");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // #738: the carried marker goes into its item, indented, so the list
    // stays one list (the legacy rollback walked it to the list's end).
    expect(result.content).toBe(`## Target\n- first item\n  ${comment}\n- second item\n## Next\nkeep\n`);
  });

  it("refuses a missing marker whose quote is absent or ambiguous, even when explicitly carried", () => {
    const comment = envelope({ id: "c-1", anchor: "repeat" });
    const current = `## Target\nrepeat\n${comment}\n`;
    expect(replace(current, "## Target\ngone\n")).toEqual({
      ok: false,
      code: "bad_request",
      detail: { reason: "marker_not_carried", markerIds: ["c-1"] },
    });
    expect(replace(current, `## Target\nrepeat and repeat\n${comment}\n`)).toEqual({
      ok: false,
      code: "bad_request",
      detail: { reason: "marker_not_carried", markerIds: ["c-1"] },
    });
  });

  it("refuses an explicit marker placement that rebinds to matching prose outside the section", () => {
    const comment = envelope({ id: "c-1", anchor: "repeat" });
    const current = `# Doc\nrepeat\n\n## Target\nrepeat\n${comment}\n`;
    expect(replace(current, `## Target\n${comment}\nrepeat\n`)).toEqual({
      ok: false,
      code: "bad_request",
      detail: { reason: "marker_not_carried", markerIds: ["c-1"] },
    });
  });

  it("allows an exact no-op to preserve an already ambiguous anchor", () => {
    const comment = envelope({ id: "c-1", anchor: "repeat" });
    const current = `## Target\nrepeat and repeat\n${comment}\n`;
    expect(replace(current, current)).toEqual({ ok: true, content: current, carriedMarkers: 0 });
  });

  it("refuses new, altered, or duplicated marker envelopes", () => {
    const comment = envelope({ id: "c-1", anchor: "sentence" });
    const other = envelope({ id: "c-2", anchor: "sentence" });
    const current = `## Target\nsentence\n${comment}\n`;
    expect(replace(current, `## Target\nsentence\n${other}\n`)).toMatchObject({ ok: false, code: "bad_request" });
    expect(replace(current, `## Target\nsentence\n${comment}\n${comment}\n`)).toMatchObject({
      ok: false,
      code: "bad_request",
    });
  });

  it("refuses an unclosed HTML comment opener that would swallow the outside heading", () => {
    const current = "## Target\nbody\n\n## Outside\nkeep\n";
    expect(replace(current, "## Target\nbody\n<!-- opened")).toMatchObject({
      ok: false,
      code: "bad_request",
    });
  });

  it("refuses a newly introduced closed HTML comment", () => {
    const current = "## Target\nbody\n";
    expect(replace(current, "## Target\nbody\n<!-- new ordinary comment -->\n")).toMatchObject({
      ok: false,
      code: "bad_request",
    });
  });

  it("refuses deletion of an existing ordinary HTML comment", () => {
    const current = "## Target\nbody\n<!-- preserve ordinary comment -->\n";
    expect(replace(current, "## Target\nupdated\n")).toMatchObject({
      ok: false,
      code: "bad_request",
    });
  });

  it("auto-carries a marker while preserving the same ordinary HTML comment", () => {
    const comment = envelope({ id: "c-1", anchor: "sentence" });
    const ordinary = "<!-- preserve ordinary comment -->";
    const current = `## Target\nsentence\n${ordinary}\n${comment}\n`;
    const result = replace(current, `## Target\nsentence updated\n${ordinary}\n`);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.carriedMarkers).toBe(1);
    expect(result.content).toContain(ordinary);
    expect(result.content).toContain(comment);
  });

  it("preserves malformed marker bytes only when the replacement carries them unchanged", () => {
    const malformed = '<!-- @draftmesh{"type":"comment","id":"broken"} -->';
    const current = `## Target\nbody\n${malformed}\n`;
    expect(replace(current, `## Target\nupdated\n${malformed}\n`)).toMatchObject({ ok: true });
    expect(replace(current, "## Target\nupdated\n")).toMatchObject({ ok: false, code: "bad_request" });
  });

  it("keeps a nested replacement inside its raw container and refuses nested append", () => {
    const current = "# Doc\n\n> ## Quoted\n> old\n\noutside\n";
    const replaced = replace(current, "> ## Quoted\n> new\n", "quoted");
    expect(replaced).toEqual({
      ok: true,
      content: "# Doc\n\n> ## Quoted\n> new\n\noutside\n",
      carriedMarkers: 0,
    });
    expect(planSectionWrite({
      path: "doc.md",
      currentContent: current,
      baseContent: current,
      section: "quoted",
      content: "more",
      append: true,
    })).toMatchObject({ ok: false, code: "bad_request" });
  });

  it("refuses section writes on non-markdown paths", () => {
    expect(planSectionWrite({
      path: "doc.html",
      currentContent: "<h2>Target</h2>",
      baseContent: "<h2>Target</h2>",
      section: "target",
      content: "new",
      append: false,
    })).toEqual({
      ok: false,
      code: "bad_request",
      detail: "section writes apply to markdown documents only",
    });
  });
});
