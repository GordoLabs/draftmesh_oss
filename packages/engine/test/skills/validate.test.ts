/**
 * The skill check (issue #257 D3): the published Agent Skills rules, read on
 * marker-stripped text, with the advisory problems that report without
 * failing.
 */
import { describe, it, expect } from "vitest";
import { skillNameMismatchAdvice, validateSkillFolder, type SkillFolderFile } from "../../src/skills/validate.js";

const codes = (files: SkillFolderFile[]): string[] =>
  validateSkillFolder(files).problems.map((p) => p.code);

const GOOD = `---
name: brand-voice
description: >
  Review copy against the brand voice, flagging deviations by severity.
  Use it when a draft is about to ship, or when auditing a page for tone.
---

# Brand voice

Read [the checklist](references/checklist.md) first, then the
[examples](./references/examples.md).

External links are not references: [the spec](https://example.com/spec) and
[mail](mailto:support@draftmesh.com) and [this section](#brand-voice).
`;

const FILES: SkillFolderFile[] = [
  { path: "SKILL.md", text: GOOD },
  { path: "references/checklist.md", text: "# Checklist\n" },
  { path: "references/examples.md", text: "# Examples\n" },
];

describe("validateSkillFolder", () => {
  it("passes a well-formed skill whose description is a folded block", () => {
    expect(validateSkillFolder(FILES)).toEqual({ ok: true, problems: [] });
  });

  it("fails a folder with no SKILL.md, and says only that", () => {
    const result = validateSkillFolder([{ path: "README.md", text: "# Hi\n" }]);
    expect(result.ok).toBe(false);
    expect(result.problems.map((p) => p.code)).toEqual(["skill_missing"]);
  });

  it("only accepts a SKILL.md at the ROOT", () => {
    expect(codes([{ path: "skills/brand/SKILL.md", text: GOOD }])).toEqual(["skill_missing"]);
  });

  it("rejects names that are not the spec's slug", () => {
    for (const name of ["Brand Voice", "-brand", "brand-", "brand--voice", "brand_voice", "a".repeat(65)]) {
      const text = GOOD.replace("name: brand-voice", `name: ${name}`);
      expect(codes([{ path: "SKILL.md", text }, ...FILES.slice(1)]), name).toContain("name_invalid");
    }
  });

  it("requires a name and a description at all", () => {
    const bare = "---\ntitle: Brand voice\n---\n\n# Brand voice\n";
    expect(codes([{ path: "SKILL.md", text: bare }])).toEqual(["name_invalid", "description_invalid"]);
  });

  it("rejects a description past 1024 characters", () => {
    const text = GOOD.replace(/description: >[\s\S]*?---/u, `description: ${"x".repeat(1025)}\n---`);
    expect(codes([{ path: "SKILL.md", text }, ...FILES.slice(1)])).toEqual(["description_invalid"]);
  });

  it("reads the MARKER-STRIPPED text — a comment thread is not part of the skill", () => {
    // A review conversation that quotes a link must not be read as a
    // reference the folder has to contain (D3), and must not count against
    // the 500-line budget either.
    const marker =
      '<!-- @draftmesh{"type":"comment","id":"m1","author":"Ada","principalKind":"user","timestamp":"2026-09-11T10:00:00.000Z","status":"open","payload":{"text":"should this point at [the old checklist](references/gone.md)?"}} -->';
    const text = `${GOOD}\n${marker}\n`;
    expect(validateSkillFolder([{ path: "SKILL.md", text }, ...FILES.slice(1)])).toEqual({
      ok: true,
      problems: [],
    });
  });

  it("fails a reference that is not in the workspace", () => {
    const result = validateSkillFolder([FILES[0] as SkillFolderFile, FILES[1] as SkillFolderFile]);
    expect(result.ok).toBe(false);
    expect(result.problems).toEqual([
      expect.objectContaining({ code: "reference_missing", path: "references/examples.md" }),
    ]);
  });

  it("ignores a reference written inside a fenced code block", () => {
    const text = `${GOOD}\n\`\`\`md\n[an example](references/nowhere.md)\n\`\`\`\n`;
    expect(validateSkillFolder([{ path: "SKILL.md", text }, ...FILES.slice(1)]).ok).toBe(true);
  });

  it("advises — without failing — on a reference more than one level deep", () => {
    const text = GOOD.replace("./references/examples.md", "./references/deep/examples.md");
    const result = validateSkillFolder([
      { path: "SKILL.md", text },
      FILES[1] as SkillFolderFile,
      { path: "references/deep/examples.md", text: "# Examples\n" },
    ]);
    expect(result.ok).toBe(true);
    expect(result.problems.map((p) => p.code)).toEqual(["reference_deep"]);
  });

  it("advises — without failing — on a SKILL.md past 500 lines", () => {
    const text = `${GOOD}${"\nfiller\n".repeat(400)}`;
    const result = validateSkillFolder([{ path: "SKILL.md", text }, ...FILES.slice(1)]);
    expect(result.ok).toBe(true);
    expect(result.problems.map((p) => p.code)).toEqual(["skill_long"]);
  });

  it("tolerates unknown frontmatter keys — the spec's extension point", () => {
    const text = GOOD.replace("name: brand-voice", "license: MIT\nallowed-tools: Read, Grep\nname: brand-voice");
    expect(validateSkillFolder([{ path: "SKILL.md", text }, ...FILES.slice(1)]).ok).toBe(true);
  });
});

describe("skillNameMismatchAdvice", () => {
  it("is silent when the workspace name slugs to the skill name", () => {
    expect(skillNameMismatchAdvice("Brand voice", "brand-voice")).toBeNull();
    expect(skillNameMismatchAdvice("Brand Voice!", "brand-voice")).toBeNull();
  });

  it("names both when they disagree", () => {
    const advice = skillNameMismatchAdvice("Tone of voice", "brand-voice");
    expect(advice).toContain("Tone of voice");
    expect(advice).toContain("brand-voice");
  });

  it("has nothing to say without a skill name", () => {
    expect(skillNameMismatchAdvice("Tone of voice", undefined)).toBeNull();
    expect(skillNameMismatchAdvice("Tone of voice", "")).toBeNull();
  });
});
