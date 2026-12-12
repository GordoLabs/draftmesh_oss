// Pure, dependency-free helpers over the workspace kinds (issue #257,
// specs/workspace-types-design.md). Every surface — picker, landing header,
// map renderer, MCP tool descriptions — labels and groups kinds from HERE, so
// "Dashboard" is spelled one way and the page kinds are one list.

import type { WorkspaceKind } from "./daemon-api.js";

/**
 * The word a person sees for each kind (D7): the kinds are the user-facing
 * nouns, while "workspace" stays the collective and the API noun. Copy rule
 * for every surface — never say "workspace" where a kind noun fits.
 */
export const WORKSPACE_KIND_LABELS: Record<WorkspaceKind, string> = {
  project: "Project",
  skill: "Skill",
  dashboard: "Dashboard",
  prototype: "Prototype",
  memory: "Memory",
};

/** Longest slug the Agent Skills spec accepts for a skill's `name`. */
const SKILL_SLUG_MAX = 64;

/**
 * Slug a display name into a skill `name` the Agent Skills spec accepts:
 * lowercase, `[a-z0-9-]` only, no leading, trailing or doubled hyphens, at
 * most 64 characters. Used to seed the scaffolded `SKILL.md` from the
 * workspace's name (D3) — never to RENAME an existing skill, whose name is
 * whatever its frontmatter says.
 *
 * The 64-character cap is applied before the final hyphen trim, so a
 * truncation that lands on a hyphen cannot produce a slug the validator would
 * then reject for a trailing hyphen.
 *
 * A name with no slug-able characters at all ("!!!", "日本語") yields the
 * EMPTY string. That is deliberate and not an error condition here: this
 * function does not validate, it transforms, and an empty `name:` is caught
 * by the skill check with a message about the name — which is far more useful
 * than a silently invented placeholder the author never chose.
 */
export function skillSlugFromName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return slug.slice(0, SKILL_SLUG_MAX).replace(/-+$/, "");
}
