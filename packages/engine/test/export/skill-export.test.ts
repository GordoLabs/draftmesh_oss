/**
 * Skill export (issue #257 D6): the tree that comes out is the skill
 * directory the spec describes — one named folder, markers stripped from the
 * formats that carry them, data and binaries verbatim, and nothing added.
 */
import { describe, it, expect } from "vitest";
import { unzipSync, strFromU8 } from "fflate";
import { assembleSkillExport, zipSkillExport } from "../../src/export/skill-export.js";

const MARKER =
  '<!-- @draftmesh{"type":"comment","id":"m1","author":"Ada","principalKind":"user","timestamp":"2026-09-11T10:00:00.000Z","status":"open","payload":{"text":"tighten this"}} -->';

const decoder = new TextDecoder();
const textOf = (entries: { path: string; data: Uint8Array }[], path: string): string =>
  decoder.decode(entries.find((e) => e.path === path)?.data ?? new Uint8Array());

describe("assembleSkillExport", () => {
  it("prefixes every entry with the skill's own folder", () => {
    const { entries } = assembleSkillExport({
      skillName: "brand-voice",
      files: [
        { path: "SKILL.md", text: "# Brand voice\n" },
        { path: "references/checklist.md", text: "# Checklist\n" },
        { path: "assets/logo.png", bytes: new Uint8Array([1, 2, 3]) },
      ],
    });
    expect(entries.map((e) => e.path)).toEqual([
      "brand-voice/SKILL.md",
      "brand-voice/references/checklist.md",
      "brand-voice/assets/logo.png",
    ]);
  });

  it("strips markers from the formats that carry them and copies everything else verbatim", () => {
    const json = `{"note": "${MARKER.replace(/"/gu, '\\"')}"}`;
    const { entries } = assembleSkillExport({
      skillName: "brand-voice",
      files: [
        { path: "SKILL.md", text: `# Brand voice\n${MARKER}\nBody.\n` },
        { path: "references/page.html", text: `<h1>Hi</h1>\n${MARKER}\n` },
        { path: "data.json", text: json },
        { path: "scripts/check.py", text: `# ${MARKER}\nprint("hi")\n` },
      ],
    });
    expect(textOf(entries, "brand-voice/SKILL.md")).toBe("# Brand voice\nBody.\n");
    expect(textOf(entries, "brand-voice/references/page.html")).toBe("<h1>Hi</h1>\n");
    // `.json` and an unregistered `scripts/` file are copied byte for byte —
    // neither is a DraftMesh document that can carry a comment thread.
    expect(textOf(entries, "brand-voice/data.json")).toBe(json);
    expect(textOf(entries, "brand-voice/scripts/check.py")).toContain("@draftmesh");
  });

  it("adds nothing: the entry set is exactly the files handed in", () => {
    const { entries } = assembleSkillExport({
      skillName: "brand-voice",
      files: [{ path: "SKILL.md", text: "---\nname: brand-voice\ndescription: d\n---\n" }],
    });
    expect(entries).toHaveLength(1);
    expect(textOf(entries, "brand-voice/SKILL.md")).toBe("---\nname: brand-voice\ndescription: d\n---\n");
  });

  it("never emits an absolute path or a traversal — it drops them and says so", () => {
    const { entries, skipped } = assembleSkillExport({
      skillName: "brand-voice",
      files: [
        { path: "SKILL.md", text: "# S\n" },
        { path: "/etc/passwd", text: "root\n" },
        { path: "../outside.md", text: "no\n" },
        { path: "C:\\Windows\\evil.md", text: "no\n" },
        { path: "empty.md" },
      ],
    });
    expect(entries.map((e) => e.path)).toEqual(["brand-voice/SKILL.md"]);
    expect(skipped).toEqual([
      { path: "/etc/passwd", reason: "unsafe_path" },
      { path: "../outside.md", reason: "unsafe_path" },
      { path: "C:\\Windows\\evil.md", reason: "unsafe_path" },
      { path: "empty.md", reason: "no_content" },
    ]);
    expect(entries.every((e) => !e.path.startsWith("/"))).toBe(true);
  });

  it("refuses a skill name that is not one path segment", () => {
    for (const skillName of ["", "  ", "a/b", "../escape"]) {
      expect(() => assembleSkillExport({ skillName, files: [] }), skillName).toThrow(/skill/u);
    }
  });
});

describe("zipSkillExport", () => {
  it("round-trips the assembled tree", () => {
    const { entries } = assembleSkillExport({
      skillName: "brand-voice",
      files: [
        { path: "SKILL.md", text: `---\nname: brand-voice\ndescription: d\n---\n${MARKER}\nBody.\n` },
        { path: "assets/logo.png", bytes: new Uint8Array([137, 80, 78, 71]) },
      ],
    });
    const unzipped = unzipSync(zipSkillExport(entries));
    expect(Object.keys(unzipped).sort()).toEqual(["brand-voice/SKILL.md", "brand-voice/assets/logo.png"]);
    expect(strFromU8(unzipped["brand-voice/SKILL.md"] as Uint8Array)).toBe(
      "---\nname: brand-voice\ndescription: d\n---\nBody.\n"
    );
    expect(Array.from(unzipped["brand-voice/assets/logo.png"] as Uint8Array)).toEqual([137, 80, 78, 71]);
  });
});
