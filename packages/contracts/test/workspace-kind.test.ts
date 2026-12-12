import { describe, it, expect } from "vitest";
import {
  WORKSPACE_KINDS,
  isWorkspaceKind,
  type WorkspaceKind,
} from "../src/daemon-api.js";
import {
  WORKSPACE_KIND_LABELS,
  skillSlugFromName,
} from "../src/workspace-kind.js";

describe("WORKSPACE_KINDS / isWorkspaceKind", () => {
  it("is the five kinds, in picker order — memory (issue #707) appended last", () => {
    expect([...WORKSPACE_KINDS]).toEqual(["project", "skill", "dashboard", "prototype", "memory"]);
  });

  it("accepts every kind and rejects everything else", () => {
    for (const kind of WORKSPACE_KINDS) expect(isWorkspaceKind(kind)).toBe(true);
    for (const value of ["general", "notebook", "", "Project", null, undefined, 1, {}]) {
      expect(isWorkspaceKind(value), String(value)).toBe(false);
    }
  });
});

describe("WORKSPACE_KIND_LABELS", () => {
  it("labels every kind — the type makes an omission a compile error", () => {
    for (const kind of WORKSPACE_KINDS) {
      expect(WORKSPACE_KIND_LABELS[kind]).toBeTruthy();
    }
    expect(WORKSPACE_KIND_LABELS).toEqual({
      project: "Project",
      skill: "Skill",
      dashboard: "Dashboard",
      prototype: "Prototype",
      memory: "Memory",
    });
  });
});

describe("skillSlugFromName", () => {
  it.each<[string, string]>([
    ["Brand voice", "brand-voice"],
    ["BRAND Voice", "brand-voice"],
    ["  spaced  out  ", "spaced-out"],
    ["Already-a-slug", "already-a-slug"],
    ["double--hyphen", "double-hyphen"],
    ["-leading and trailing-", "leading-and-trailing"],
    ["Release Notes (2026)", "release-notes-2026"],
    ["emoji 🚀 name", "emoji-name"],
    ["under_score", "under-score"],
  ])("slugs %j to %j", (input, expected) => {
    expect(skillSlugFromName(input)).toBe(expected);
  });

  it("caps at 64 characters", () => {
    const slug = skillSlugFromName("a".repeat(200));
    expect(slug).toHaveLength(64);
  });

  it("never ends on a hyphen the cap created — the validator would reject that", () => {
    // 63 'a', then a space: a naive slice(0, 64) leaves a trailing hyphen.
    const slug = skillSlugFromName(`${"a".repeat(63)} tail`);
    expect(slug).toBe("a".repeat(63));
    expect(slug.endsWith("-")).toBe(false);
    expect(slug).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
  });

  it("returns the empty string when nothing slugs — validation's job, not this function's", () => {
    expect(skillSlugFromName("!!!")).toBe("");
    expect(skillSlugFromName("")).toBe("");
    expect(skillSlugFromName("日本語")).toBe("");
  });

  it("always produces something the Agent Skills name rule accepts (or nothing)", () => {
    const inputs = ["Brand voice", "a".repeat(120), "-- weird -- name --", "9 lives", "x"];
    for (const input of inputs) {
      const slug = skillSlugFromName(input);
      if (slug === "") continue;
      expect(slug, input).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
      expect(slug.length, input).toBeLessThanOrEqual(64);
    }
  });
});

describe("kind labels cover the union exhaustively", () => {
  it("every WorkspaceKind has a label and every label key is a kind", () => {
    const keys = Object.keys(WORKSPACE_KIND_LABELS) as WorkspaceKind[];
    expect(new Set(keys)).toEqual(new Set(WORKSPACE_KINDS));
  });
});
