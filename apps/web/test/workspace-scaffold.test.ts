// Issue #257 (D3): what each kind writes into a brand-new workspace.
//
// The scaffold is what a person judges the kind by five seconds after
// creating one, and a SKILL.md whose `name:` the skill check rejects would be
// the product failing its own validator on the file it wrote itself.

import { describe, expect, it } from "vitest";
import { skillSlugFromName } from "@draftmesh/contracts";
import {
  FALLBACK_SKILL_SLUG,
  scaffoldDocsFor,
  scaffoldSkillSlug,
} from "../src/workspaces/workspace-scaffold";

/** The Agent Skills spec's own shape for `name` (D3). */
const VALID_SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

function frontmatter(content: string): Record<string, string> {
  const match = /^---\n([\s\S]*?)\n---\n/.exec(content);
  if (match === null) throw new Error("no frontmatter");
  const out: Record<string, string> = {};
  for (const line of match[1]!.split("\n")) {
    const at = line.indexOf(":");
    if (at === -1) continue;
    const value = line.slice(at + 1).trim();
    out[line.slice(0, at).trim()] =
      value.startsWith('"') && value.endsWith('"') ? JSON.parse(value) : value;
  }
  return out;
}

describe("skill scaffold", () => {
  it("writes SKILL.md with a slug the spec accepts", () => {
    const docs = scaffoldDocsFor("skill", "Brand Voice & Tone");
    expect(docs.map((d) => d.path)).toEqual(["SKILL.md"]);
    const fm = frontmatter(docs[0]!.content);
    expect(fm["name"]).toBe("brand-voice-tone");
    expect(fm["name"]).toMatch(VALID_SLUG);
    expect(fm["name"]!.length).toBeLessThanOrEqual(64);
  });

  it("never writes an empty name, even when nothing in the name slugs", () => {
    // skillSlugFromName is deliberately "" here — a scaffold may not be.
    expect(skillSlugFromName("日本語")).toBe("");
    expect(scaffoldSkillSlug("日本語")).toBe(FALLBACK_SKILL_SLUG);
    const fm = frontmatter(scaffoldDocsFor("skill", "日本語")[0]!.content);
    expect(fm["name"]).toMatch(VALID_SLUG);
  });

  it("caps a very long name at the spec's 64 characters with no trailing hyphen", () => {
    const fm = frontmatter(scaffoldDocsFor("skill", "a ".repeat(80))[0]!.content);
    expect(fm["name"]!.length).toBeLessThanOrEqual(64);
    expect(fm["name"]).toMatch(VALID_SLUG);
  });

  it("writes a description that says what it does AND when to use it", () => {
    const fm = frontmatter(scaffoldDocsFor("skill", "Brand voice")[0]!.content);
    const description = fm["description"] ?? "";
    expect(description.length).toBeGreaterThan(0);
    expect(description.length).toBeLessThanOrEqual(1024);
    expect(description).toContain("when");
  });
});

describe("page scaffolds", () => {
  it("writes data.json BEFORE index.html for a dashboard", () => {
    const docs = scaffoldDocsFor("dashboard", "Pricing model");
    expect(docs.map((d) => d.path)).toEqual(["data.json", "index.html"]);
    expect(() => JSON.parse(docs[0]!.content)).not.toThrow();
  });

  it("wires the dashboard page to the window.draftmesh bridge", () => {
    const page = scaffoldDocsFor("dashboard", "Pricing model")[1]!.content;
    expect(page).toContain('window.draftmesh.readJson("data.json")');
    expect(page).toContain('window.draftmesh.onDataChange("data.json"');
    expect(page).toContain("window.draftmesh.writeJson(");
    // The documented startup pattern: use the bridge, else wait for it.
    expect(page).toContain("draftmesh-ready");
  });

  it("writes one page for a prototype and nothing for a project", () => {
    expect(scaffoldDocsFor("prototype", "Workspace types").map((d) => d.path)).toEqual([
      "index.html",
    ]);
    expect(scaffoldDocsFor("project", "Anything")).toEqual([]);
    expect(scaffoldDocsFor(null, "Anything")).toEqual([]);
  });

  it("escapes a name that would otherwise inject markup", () => {
    const page = scaffoldDocsFor("prototype", '<script>alert("x")</script>')[0]!.content;
    expect(page).not.toContain("<script>alert");
    expect(page).toContain("&lt;script&gt;");
  });
});

describe("memory is not a creatable kind", () => {
  it("scaffolds a memory workspace as a project: nothing", () => {
    expect(scaffoldDocsFor("memory", "Team memory")).toEqual([]);
  });
});
