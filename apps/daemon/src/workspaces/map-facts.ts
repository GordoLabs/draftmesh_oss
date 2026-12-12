// #257 D5 — the workspace-facts block the map's ROOT scope carries.
//
// ONE builder, three call sites: the `/v1/workspaces/{ws}/map` route
// (http.ts), the local daemon's MCP surface, and the hosted door's three
// postures. They must agree, because `read_workspace_map`, the
// `draftmesh://workspaces/{ws}/map` resource and the route all answer from the
// same engine call — a second implementation is a second answer to "what kind
// is this workspace" and the first place the two doors would drift.
//
// It is a CALLBACK the engine invokes, never a value computed before the call:
// the skill catalog's `name`/`description` are derived by the map SWEEP (they
// ride `StoredMapDoc.skillFront`), so they are not knowable until the sweep has
// run. See `WorkspaceMapDeps.facts` in packages/engine/src/docs/workspace-map.ts.
//
// THE LEAK RULE (D4) is inherited rather than re-implemented: `kind` and
// `links` are lifted wholesale off the caller's own DECORATED workspace row —
// the row `decorateWorkspaceFacts` produced against the caller's complete
// visible set. Resolving links here from `WorkspaceFactsStore.partOf` /
// `children()` would mean a second visibility filter to keep in step with the
// first, and `children()` answers bare ids with no filter at all.

import type { SkillCatalog, WorkspaceMapFacts, WorkspaceSummary } from "@draftmesh/contracts";
import type { DocStore } from "@draftmesh/engine/docs/doc-store";
import { enumerateAllDocs } from "@draftmesh/engine/docs/doc-store";
import type { StoredWorkspaceRoot } from "@draftmesh/engine/docs/workspace-map";
import { SKILL_DOC_PATH } from "@draftmesh/engine/docs/workspace-map";
import type { SkillFolderFile } from "@draftmesh/engine/skills/validate";
import { validateSkillFolder } from "@draftmesh/engine/skills/validate";
import { resolveApprovedSkillVersion } from "../docs/skill-package.js";

/** The engine sweep's own page size — the same walk, so the same bound. */
const LIST_PAGE_SIZE = 500;

export interface WorkspaceMapFactsInput {
  workspaceId: string;
  /**
   * The caller's DECORATED visible workspace rows — `kind` and `links` already
   * resolved against that same set (`decorateWorkspaceFacts`, or the cloud
   * directory's `resolveWorkspaceLinks`). Anything narrower silently drops
   * real links; anything wider leaks.
   */
  visible: () => Promise<WorkspaceSummary[]>;
  /**
   * The store the map sweep itself was driven from — the CALLER's resolved,
   * grant-scoped store, so the skill check sees exactly the documents this
   * caller may see and a doc-scoped grant fails closed inside the store.
   */
  store: DocStore;
}

/**
 * The facts callback for one map read. Never throws: a facts block is a
 * decoration on an orientation surface, and a workspace listing (or a skill
 * check) that fails must not take down the map. The degraded answer is an
 * untyped, unlinked block — the same shape a host that holds no facts serves.
 */
export function workspaceMapFacts(
  input: WorkspaceMapFactsInput
): (root: StoredWorkspaceRoot, scope?: string) => Promise<WorkspaceMapFacts> {
  return async (root, scope = "") => {
    let row: WorkspaceSummary | undefined;
    try {
      row = (await input.visible()).find((summary) => summary.ws === input.workspaceId);
    } catch {
      row = undefined;
    }

    const facts: WorkspaceMapFacts = {
      kind: row?.kind ?? null,
      // `links` absent on the row means "this door does not resolve links"
      // (the hosted standing-agent and task-callback directories, a host with
      // no facts store). `WorkspaceMapFacts.links` is REQUIRED, so that
      // distinction cannot survive here and an unknown collapses to `[]` —
      // forced by the contract, not a leak: the rendering is identical either
      // way (no Part-of and no Contains lines), and no id is ever invented.
      links: row?.links ?? [],
      ...(root.looksLike !== undefined ? { looksLike: root.looksLike } : {}),
      // Issue #1086: a shared-in workspace's guides and summaries are its
      // owner's content — say whose, off the caller's own row.
      ...(row?.access === "shared" && row.ownerTenantId !== undefined
        ? { ownerTenantId: row.ownerTenantId }
        : {}),
      ...(row?.access === "shared" && row.ownerPrincipalId !== undefined
        ? { ownerPrincipalId: row.ownerPrincipalId }
        : {}),
    };

    // Issue #1086: below the root the engine reads only the owner
    // provenance, so the skill lookups are not paid for there.
    if (scope !== "") return facts;

    // D3/D5: the catalog rides the CHOSEN kind, never `looksLike`. A folder
    // that merely looks like a skill is being offered the kind, not held to
    // its rules; a workspace someone typed `skill` is.
    if (facts.kind !== "skill") return facts;

    const skill = await skillCatalog(input.store, root);
    const skillInstall = await skillInstallFacts(input, row);
    return {
      ...facts,
      ...(skill !== undefined ? { skill } : {}),
      ...(skillInstall !== undefined ? { skillInstall } : {}),
    };
  };
}

/**
 * Issue #707 D5: the install gate block — the owner's gate (unchosen reads as
 * latest), whether an install must take an approved version, and the approved
 * version when there is one. No organization can require the gate on this
 * host, so `orgRequired` is always false and only the strict history rule
 * counts approvals. `undefined` when the approval lookup fails: no block is a
 * smaller lie than "no approved version" for a skill that has one.
 */
async function skillInstallFacts(
  input: WorkspaceMapFactsInput,
  row: WorkspaceSummary | undefined
): Promise<WorkspaceMapFacts["skillInstall"]> {
  const gate = row?.skillInstallGate ?? "latest";
  const orgRequired = false;
  const required = gate === "approved";
  let approved: Awaited<ReturnType<typeof resolveApprovedSkillVersion>>;
  try {
    approved = await resolveApprovedSkillVersion(input.store);
  } catch {
    return undefined;
  }
  if (!approved.ok) return undefined;
  return { gate, required, orgRequired, approved: approved.value };
}

/**
 * The `SKILL.md` catalog plus the D3 verdict.
 *
 * Exactly ONE document is read: `validateSkillFolder` consults every other
 * path only for its PRESENCE (`SkillFolderFile.text` is optional for that
 * reason), and reading the whole workspace on the map's root scope would be a
 * per-request regression on the hottest orientation path.
 *
 * `undefined` — no verdict at all — when the listing fails. Reporting
 * `skill_missing` because a list errored would tell someone their skill is
 * broken when their network is, and export refuses on this verdict.
 */
async function skillCatalog(
  store: DocStore,
  root: StoredWorkspaceRoot
): Promise<SkillCatalog | undefined> {
  // Paged to exhaustion: a truncated path list makes real references look
  // absent, which is `reference_missing` — a wrong answer in the alarming
  // direction, and the one that refuses an export.
  let listed;
  try {
    listed = await enumerateAllDocs(store, LIST_PAGE_SIZE);
  } catch {
    return undefined;
  }
  if (!listed.ok) return undefined;

  const files: SkillFolderFile[] = [];
  let skillText: string | undefined;
  for (const item of listed.value) {
    if (item.path === SKILL_DOC_PATH) {
      // RAW content: the validator strips markers itself, so a comment thread
      // inside SKILL.md is not read as part of the skill.
      const read = await store.read(item.path).catch(() => undefined);
      // A binary `SKILL.md` cannot happen through a descriptor row, but the
      // union must be narrowed rather than coerced: bytes are not a skill.
      if (read !== undefined && read.ok && read.value.encoding === "text") {
        skillText = read.value.content;
      }
    }
    files.push(item.path === SKILL_DOC_PATH && skillText !== undefined
      ? { path: item.path, text: skillText }
      : { path: item.path });
  }

  const verdict = validateSkillFolder(files);
  return {
    // The sweep already parsed the frontmatter (`StoredMapDoc.skillFront`);
    // this must not re-derive it, or the catalog and the map's own shape
    // detection could disagree about the same bytes.
    ...(root.skill?.name !== undefined ? { name: root.skill.name } : {}),
    ...(root.skill?.description !== undefined ? { description: root.skill.description } : {}),
    ok: verdict.ok,
    problems: verdict.problems,
  };
}
