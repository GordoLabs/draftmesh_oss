// The skill-folder check (issue #257 D3, specs/workspace-types-design.md).
//
// A kind never gates anything: an invalid skill workspace still lists, opens,
// syncs and edits. This check is what the landing page REPORTS and what
// export refuses on (D6) — nothing else consults it.
//
// Pure and format-neutral: it is handed the documents, not a filesystem, so
// the same function serves the local daemon (which can also see `scripts/`
// through its raw read) and the cloud host (which cannot). It reads the
// MARKER-STRIPPED text, because a comment thread inside `SKILL.md` is not
// part of the skill — a harness must never load a review conversation as
// instructions.
//
// The rules are the published Agent Skills spec's, not DraftMesh's: `name`
// 1-64 characters of `[a-z0-9-]` with no leading, trailing or doubled hyphen;
// `description` 1-1024 characters; `SKILL.md` at the root; unknown
// frontmatter keys TOLERATED, since that is the spec's own extension point.

import type { SkillCheckResult, SkillProblem } from "@draftmesh/contracts";
import { skillSlugFromName } from "@draftmesh/contracts";
import { stripMarkers } from "../docs/strip-markers.js";
import { readFrontmatter, SKILL_DOC_PATH } from "../docs/workspace-map.js";

/** One document as the check sees it. `text` absent = a binary or unread file: it counts as present, nothing more. */
export interface SkillFolderFile {
  path: string;
  text?: string;
}

/** Longest `SKILL.md` the spec asks for before it recommends splitting into references. */
export const SKILL_MAX_LINES = 500;
const NAME_MAX = 64;
const DESCRIPTION_MAX = 1024;
const NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;

/**
 * Problems that are ADVICE: they are reported and they never flip `ok`.
 * Being explicit here — rather than deciding severity at each call site — is
 * what keeps "advisory" a property of the code rather than of whoever wrote
 * the branch.
 */
const ADVISORY_CODES: ReadonlySet<string> = new Set(["skill_long", "reference_deep"]);

/**
 * Check a skill folder. `files` is every document in the workspace, paths
 * workspace-relative and '/'-separated, with the text of the ones that have
 * any.
 */
export function validateSkillFolder(files: readonly SkillFolderFile[]): SkillCheckResult {
  const problems: SkillProblem[] = [];
  const listed = new Set(files.map((f) => f.path));
  const skill = files.find((f) => f.path === SKILL_DOC_PATH);

  if (skill === undefined) {
    problems.push({
      code: "skill_missing",
      message: `A skill needs a \`${SKILL_DOC_PATH}\` at the top of the folder — it is the file a harness loads.`,
      path: SKILL_DOC_PATH,
    });
    return verdict(problems);
  }

  const text = stripMarkers(skill.text ?? "");
  const front = readSkillDocFrontmatter(text);

  const name = front.name;
  if (name === undefined || name === "") {
    problems.push({
      code: "name_invalid",
      message: "`SKILL.md` needs a `name:` in its frontmatter — lowercase letters, digits and single hyphens.",
      path: SKILL_DOC_PATH,
    });
  } else if (name.length > NAME_MAX) {
    problems.push({
      code: "name_invalid",
      message: `The skill's \`name\` is ${name.length} characters; the limit is ${NAME_MAX}.`,
      path: SKILL_DOC_PATH,
    });
  } else if (!NAME_RE.test(name)) {
    problems.push({
      code: "name_invalid",
      message: `\`${name}\` is not a valid skill name — use lowercase letters, digits and single hyphens, with no hyphen at either end.`,
      path: SKILL_DOC_PATH,
    });
  }

  const description = front.description;
  if (description === undefined || description === "") {
    problems.push({
      code: "description_invalid",
      message:
        "`SKILL.md` needs a `description:` in its frontmatter — say what the skill does AND when to use it, so a harness can choose it.",
      path: SKILL_DOC_PATH,
    });
  } else if (description.length > DESCRIPTION_MAX) {
    problems.push({
      code: "description_invalid",
      message: `The skill's \`description\` is ${description.length} characters; the limit is ${DESCRIPTION_MAX}.`,
      path: SKILL_DOC_PATH,
    });
  }

  const lines = text.split(/\r?\n/u).length;
  if (lines > SKILL_MAX_LINES) {
    problems.push({
      code: "skill_long",
      message: `\`${SKILL_DOC_PATH}\` is ${lines} lines; the spec asks for ${SKILL_MAX_LINES} or fewer — move the detail into \`references/\` and link to it.`,
      path: SKILL_DOC_PATH,
    });
  }

  for (const ref of relativeReferences(text)) {
    if (!listed.has(ref)) {
      problems.push({
        code: "reference_missing",
        message: `\`${SKILL_DOC_PATH}\` links to \`${ref}\`, which is not in this workspace.`,
        path: ref,
      });
      continue;
    }
    if (ref.split("/").length > 2) {
      problems.push({
        code: "reference_deep",
        message: `\`${ref}\` is more than one folder deep — a harness reads a skill's references one level down (\`references/x.md\`).`,
        path: ref,
      });
    }
  }

  return verdict(problems);
}

function verdict(problems: SkillProblem[]): SkillCheckResult {
  return { ok: problems.every((p) => ADVISORY_CODES.has(p.code)), problems };
}

/** The frontmatter of a `SKILL.md`, already marker-stripped. */
function readSkillDocFrontmatter(text: string): { name?: string; description?: string } {
  const fm = /^---\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/u.exec(text);
  if (fm === null) return {};
  const front = readFrontmatter(fm[1] ?? "");
  return {
    ...(front.name !== undefined ? { name: front.name } : {}),
    ...(front.description !== undefined ? { description: front.description } : {}),
  };
}

/**
 * The workspace-relative targets `SKILL.md` points at: markdown links and
 * images, minus everything that is not a path into this folder — absolute
 * URLs, protocol-relative ones, `mailto:`, bare fragments, and absolute
 * paths. Fenced code is skipped, so an example in a code block is not read
 * as a reference the folder must contain.
 *
 * Deliberately a scan and not a markdown parse: it runs on a request path
 * beside the map sweep, the same reason `dropCommentBlocks` is a line scan.
 */
function relativeReferences(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  let fence: string | null = null;
  for (const line of text.split(/\r?\n/u)) {
    const open = /^\s*(`{3,}|~{3,})/u.exec(line);
    if (open !== null) {
      const delim = (open[1] ?? "")[0] ?? "";
      if (fence === null) fence = delim;
      else if (fence === delim) fence = null;
      continue;
    }
    if (fence !== null) continue;
    for (const m of line.matchAll(/\]\(\s*<?([^)<>\s]+)>?(?:\s+["'(][^)]*)?\)/gu)) {
      const target = normalizeReference(m[1] ?? "");
      if (target === null || seen.has(target)) continue;
      seen.add(target);
      out.push(target);
    }
  }
  return out;
}

/** A link target as a workspace-relative path, or null when it is not one. */
function normalizeReference(raw: string): string | null {
  const target = raw.split("#")[0]?.split("?")[0] ?? "";
  if (target === "") return null;
  if (/^[a-z][a-z0-9+.-]*:/iu.test(target)) return null;
  if (target.startsWith("//") || target.startsWith("/")) return null;
  const trimmed = target.replace(/^\.\//u, "");
  if (trimmed === "" || trimmed.startsWith("../") || trimmed.split("/").includes("..")) return null;
  return decodeSafely(trimmed);
}

function decodeSafely(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/**
 * The one thing this check says about the WORKSPACE's name (D3): the skill's
 * real name is its frontmatter `name`, and a display name that disagrees is
 * advice, never a failure — the spec fixes the slug, the person chooses what
 * to call the folder. Null when they agree, or when there is nothing to
 * compare.
 */
export function skillNameMismatchAdvice(workspaceName: string, skillName: string | undefined): string | null {
  if (skillName === undefined || skillName === "" || workspaceName === "") return null;
  // The same slug the scaffold would have written, so "agrees" means exactly
  // what "created from this name" produces (D3).
  if (skillSlugFromName(workspaceName) === skillName) return null;
  return `This workspace is called “${workspaceName}”; the skill is \`${skillName}\`. Harnesses use the skill's name — renaming the workspace never changes it.`;
}
