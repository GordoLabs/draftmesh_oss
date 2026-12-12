// The skill package one export or install ships (issue #257 D3/D6).
//
// ONE builder, two routes: `GET …/export?format=skill` zips what this
// produces, and `POST …/install-skill` writes the same tree into the
// harness directories on this computer. A second collection pass would be a
// second answer to "what is in this skill", and the first place a zip and an
// installed copy would drift.
//
// Host-neutral on purpose. It is handed a resolved DocStore — the CALLER's,
// so a grant that narrows the workspace fails closed inside the store — plus
// an OPTIONAL raw-file reader for the paths the DocStore cannot see. Export
// therefore works on BOTH hosts (D6: "the cloud host offers export only"),
// and the local host's export can be richer when it has unsupported raw files
// that never entered the synced DocStore. Registered `.py`/`.sh` scripts are
// ordinary documents on both hosts.
//
// Everything it decides is the engine's: `validateSkillFolder` (D3) says
// whether the skill may go at all, `readSkillFrontmatter` names the folder
// (D6: the skill's name is its frontmatter `name`, never the workspace's),
// and `assembleSkillExport` strips markers per format. Nothing here reads
// bytes for meaning.

import {
  DRAFTMESH_MARKER_TOKEN,
  parseMarkers,
  type Annotation,
  type ApprovalPayload,
  type SkillInstallationTarget,
  type SkillInstallTarget,
  type SkillProblem,
} from "@draftmesh/contracts";
import type { DocError, DocResult, DocStore } from "@draftmesh/engine/docs/doc-store";
import { enumerateAllDocs } from "@draftmesh/engine/docs/doc-store";
import type { SkillExportEntry, SkillExportFile } from "@draftmesh/engine/export/skill-export";
import { assembleSkillExport } from "@draftmesh/engine/export/skill-export";
import type { SkillFolderFile } from "@draftmesh/engine/skills/validate";
import { validateSkillFolder } from "@draftmesh/engine/skills/validate";
import { readSkillFrontmatter, SKILL_DOC_PATH } from "@draftmesh/engine/docs/workspace-map";
import { increment } from "@draftmesh/platform/obs/metrics";

/** The engine sweep's own page size — the same walk, so the same bound. */
const LIST_PAGE_SIZE = 500;

/**
 * Ceiling on everything one package holds in memory at once. A skill is a
 * handful of markdown files; this exists because a kind is never a gate (D3),
 * so nothing stops someone typing a 4 GB media folder `skill` and then asking
 * for a zip of it.
 */
const MAX_PACKAGE_BYTES = 64 * 1024 * 1024;

/** The path roots the local raw seam walks and package deferral may target. */
export const SKILL_EXTRA_ROOTS = ["scripts", "assets"] as const;

export function isRawSkillFilePath(path: string): boolean {
  return SKILL_EXTRA_ROOTS.some((root) => path.startsWith(`${root}/`));
}

/**
 * One file the DocStore cannot see: an unregistered `scripts/` or `assets/`
 * file, read straight off the disk by the local host. Python and shell source
 * are ordinary DocStore documents since issue #262. Bytes, never text:
 * nothing here knows an extra file's encoding, and `assembleSkillExport`
 * copies an unregistered path verbatim anyway.
 */
export interface SkillExtraFile {
  /** Workspace-relative, '/'-separated (`scripts/run.sh`). */
  path: string;
  bytes: Uint8Array;
}

/**
 * A raw file the seam found and will NOT ship, with the reason. This channel
 * exists because it did not: the seam used to return a bare `SkillExtraFile[]`,
 * so a file over the per-file cap, past the count cap, past the byte budget,
 * or simply unreadable vanished from a 200 export with no header, no problem
 * list and no field. D6 promises `references/` `assets/` `scripts/`
 * "preserved verbatim"; a package that quietly drops one is the failure a
 * person discovers on the harness that loaded the skill, weeks later.
 */
export interface SkillOmittedFile {
  path: string;
  reason: "too_large" | "budget" | "count" | "unreadable";
}

/** What a raw-file reader answers: what it will ship, and what it will not. */
export interface SkillExtraFilesResult {
  files: SkillExtraFile[];
  omitted: SkillOmittedFile[];
}

export interface SkillPackage {
  /** The frontmatter `name` — the export's single top-level folder (D6). */
  skillName: string;
  entries: SkillExportEntry[];
  /**
   * Paths the package left out, and why — the assembly's own refusals
   * (`unsafe_path`, `no_content`) MERGED with the raw seam's
   * (`too_large`, `budget`, `count`, `unreadable`). Informational; never a
   * failure (see `assembleSkillExport`) — but it must reach a caller, or a
   * 200 export is silently incomplete.
   */
  skipped: {
    path: string;
    reason: "unsafe_path" | "no_content" | SkillOmittedFile["reason"];
  }[];
  /** How many of the entries came from the raw seam rather than the DocStore. */
  extraCount: number;
}

/**
 * A refused package. `problems` rides BESIDE the error rather than inside
 * `detail`, because `detail` is typed `string` on the wire envelope and
 * `isErrorEnvelope` rejects anything else — an object there would fail the
 * client's guard and the web would fall back to a generic message. See the
 * contracts stage's note on `ErrorEnvelope.problems`.
 */
export interface SkillPackageRefusal {
  ok: false;
  error: DocError;
  problems?: SkillProblem[];
}

export type SkillPackageResult = { ok: true; value: SkillPackage } | SkillPackageRefusal;

export interface BuildSkillPackageInput {
  store: DocStore;
  workspaceId: string;
  /**
   * Issue #707 D5 (the approved-only install gate): package the workspace AS
   * IT STOOD at this version — the `versionId` of the approval on
   * `SKILL.md` — instead of HEAD. Every listed document is read with
   * `readVersion`; a document that did not exist at that version (added
   * after the approval) is skipped, so an unapproved file never ships.
   *
   * Two consequences, stated rather than fixed: the listing is today's, so a
   * file DELETED after the approval is not resurrected into the package (the
   * approved tree minus later deletions).
   */
  versionId?: string;
}

/**
 * Collect, check, and assemble — in that order, because the check decides
 * whether anything is assembled at all (D6: "validation runs first and a
 * failing skill is not exported").
 */
export async function buildSkillPackage(
  input: BuildSkillPackageInput
): Promise<SkillPackageResult> {
  // Paged to exhaustion, for the reason `map-facts.ts` states: a truncated
  // path list makes real references look absent, which is `reference_missing`,
  // which flips `ok` false, which REFUSES the export. Wrong in the alarming
  // direction.
  const listed = await enumerateAllDocs(input.store, LIST_PAGE_SIZE);
  if (!listed.ok) return { ok: false, error: listed.error };

  const files: SkillExportFile[] = [];
  const checked: SkillFolderFile[] = [];
  let skillText: string | undefined;
  let budget = MAX_PACKAGE_BYTES;
  const pinned = input.versionId;

  for (const item of listed.value) {
    const read =
      pinned === undefined
        ? await input.store.read(item.path)
        : await input.store.readVersion(item.path, pinned);
    if (!read.ok && pinned !== undefined && read.error.code === "not_found") {
      // Added after the approved version: not part of what was signed off.
      continue;
    }
    if (!read.ok) {
      // Propagated, not skipped. A document that silently vanishes from an
      // export is the failure mode a person discovers on the harness that
      // loaded the skill, weeks later.
      return { ok: false, error: read.error };
    }
    if (read.value.encoding === "text") {
      // RAW text: `assembleSkillExport` strips markers itself (gated on the
      // format), and `validateSkillFolder` strips its own copy. Pre-stripping
      // here would strip twice and skip the format gate.
      const text = read.value.content;
      budget -= Buffer.byteLength(text, "utf8");
      if (budget < 0) return { ok: false, error: tooLarge() };
      files.push({ path: item.path, text });
      checked.push({ path: item.path, text });
      if (item.path === SKILL_DOC_PATH) skillText = text;
    } else {
      budget -= read.value.bytes.byteLength;
      if (budget < 0) return { ok: false, error: tooLarge() };
      files.push({ path: item.path, bytes: read.value.bytes });
      // Presence only: the check reads text and a binary has none.
      checked.push({ path: item.path });
    }
  }

  const verdict = validateSkillFolder(checked);
  if (!verdict.ok) {
    return { ok: false, error: { code: "skill_invalid" }, problems: verdict.problems };
  }

  // D6: the folder is the frontmatter `name`, never the workspace's display
  // name. Validation just proved there is one and that it matches the spec's
  // slug rule, so this cannot be undefined — but the union is narrowed rather
  // than asserted, and a surprise reads as a problem list, not a 500.
  const skillName = skillText === undefined ? undefined : readSkillFrontmatter(skillText)?.name;
  if (skillName === undefined || skillName === "") {
    return {
      ok: false,
      error: { code: "skill_invalid" },
      problems: [
        {
          code: "name_invalid",
          message: `\`${SKILL_DOC_PATH}\` needs a \`name:\` in its frontmatter — it is the name of the exported folder.`,
          path: SKILL_DOC_PATH,
        },
      ],
    };
  }

  try {
    const assembled = assembleSkillExport({ files, skillName });
    return {
      ok: true,
      value: {
        skillName,
        entries: assembled.entries,
        skipped: assembled.skipped,
        // No raw-file seam on the hosted host: the DocStore is the whole package.
        extraCount: 0,
      },
    };
  } catch (err) {
    // `assembleSkillExport` throws when the name is not one safe path segment.
    // Unreachable behind the check above (the spec's `name` rule already
    // rejects `/` and `..`), and caught anyway because the engine stage asked
    // the route to catch rather than 500.
    return {
      ok: false,
      error: { code: "skill_invalid" },
      problems: [
        {
          code: "name_invalid",
          message: err instanceof Error ? err.message : "The skill's name cannot be a folder name.",
          path: SKILL_DOC_PATH,
        },
      ],
    };
  }
}

/**
 * `buildSkillPackage` behind the approved-only install gate (issue #707 D5) —
 * the ONE place export, install and the install-status comparison decide
 * which version they package, so the three can never disagree.
 *
 * `required` (the workspace's gate is "approved", or the org requires it):
 * package the newest approved version, and refuse `skill_not_approved` when
 * there is none. Otherwise package HEAD exactly as before; `approved` is
 * still reported (the status route shows it) and a failed lookup there reads
 * as none rather than refusing an ungated install.
 */
export async function buildGatedSkillPackage(
  input: Omit<BuildSkillPackageInput, "versionId"> & {
    required: boolean;
    /** Which approvals count on this host — see `SkillApprovalTrust`. Absent: `"history"`. */
    approvalTrust?: SkillApprovalTrust;
  }
): Promise<{ result: SkillPackageResult; approved: ApprovedSkillVersion | null }> {
  const { required, approvalTrust, ...rest } = input;
  const approved = await resolveApprovedSkillVersion(
    rest.store,
    approvalTrust !== undefined ? { approvalTrust } : {}
  );
  if (!required) {
    return { result: await buildSkillPackage(rest), approved: approved.ok ? approved.value : null };
  }
  if (!approved.ok) return { result: { ok: false, error: approved.error }, approved: null };
  if (approved.value === null) {
    return {
      result: {
        ok: false,
        error: {
          code: "skill_not_approved",
          detail:
            "This skill installs only a version a person has approved, and none has been. " +
            "Approve SKILL.md to publish the current version.",
        },
      },
      approved: null,
    };
  }
  // Version ids are per host (sync merges content, it shares no git
  // history), so a fallback pin recorded elsewhere may name nothing here.
  // Refuse that honestly rather than as a `skill_invalid` for a missing
  // SKILL.md.
  const pinnedSkill = await rest.store.readVersion(SKILL_DOC_PATH, approved.value.versionId);
  if (!pinnedSkill.ok && pinnedSkill.error.code === "not_found") {
    return {
      result: {
        ok: false,
        error: {
          code: "skill_not_approved",
          detail: "The approved version of this skill is not available on this device. Approve SKILL.md again here.",
        },
      },
      approved: approved.value,
    };
  }
  return {
    result: await buildSkillPackage({ ...rest, versionId: approved.value.versionId }),
    approved: approved.value,
  };
}

/** The version a person approved for install (issue #707 D5), as the map and the status route report it. */
export interface ApprovedSkillVersion {
  versionId: string;
  /** The approver's display name as the marker records it. */
  by: string;
  /** ISO timestamp of the approval marker. */
  at: string;
}

/**
 * Which approval markers on `SKILL.md` count, per HOST (issue #707 D11, ADR-007).
 *
 * - `"history"` — the CLOUD host, where an approval is "verified": a marker
 *   counts only when the SKILL.md version that inserted it is the
 *   daemon-stamped approval write (`kind: "approval"`, decision approved).
 *   A marker pasted by an ordinary save — an agent's `save_doc` included —
 *   never unlocks the gate (F8). This is the DEFAULT whenever a caller names
 *   no mode: fail closed.
 * - `"marker"` — the LOCAL tier, where D11 says "approvals are local
 *   markers, self-asserted per ADR-007". Everything on a device is the
 *   owner's own, and sync is content-merge: an approval made on the cloud
 *   web app (or another device) arrives here inside a SYNC commit, never an
 *   approval write, so the strict rule would refuse on the owner's own
 *   laptop a skill they approved in the browser, until re-approved there. A
 *   newest approved marker counts whatever kind of commit inserted it.
 *
 * Both modes PIN the same version — the SKILL.md commit that inserted the
 * marker — and both skip a marker whose inserting version the walk cannot
 * find. Marker mode deliberately does NOT fall back to the marker's
 * `payload.versionId`: version ids are per host (sync shares no git
 * history), so a synced marker's id names nothing here, and it is SKILL.md's
 * own version anyway, not the tree the person approved.
 */
export type SkillApprovalTrust = "history" | "marker";

/** How many SKILL.md versions one approval-commit walk reads (paged) before giving up. */
const APPROVAL_WALK_LIMIT = 200;
/** History page size for that walk. */
const APPROVAL_WALK_PAGE = 25;
/** Empty filtered pages cannot make one walk issue unbounded requests. */
const APPROVAL_WALK_REQUEST_LIMIT = APPROVAL_WALK_LIMIT;

/**
 * The newest APPROVAL on `SKILL.md` whose decision is "approved" (issue #707
 * D5), and the version an approved-only install ships. `null` when there is
 * none (no `SKILL.md`, no approval, or only "changes requested").
 *
 * WHICH VERSION. The spec pins "the snapshot at the approval's versionId,
 * the workspace-global capture HEAD" — the whole skill tree as it stood when
 * the person approved, `references/` and `scripts/` included. The marker's
 * `payload.versionId` is NOT that: since #206 it names SKILL.md's OWN latest
 * version, so a reference edited after SKILL.md's last change but before the
 * approval would be pinned to its older bytes — a tree nobody looked at. So
 * the pin is the commit that INSERTED the approval marker: a SKILL.md change,
 * found by walking SKILL.md's history newest-first until a version no longer
 * carries the marker's id.
 *
 * WHICH MARKERS COUNT (F8). A marker is only bytes in the file: anyone who
 * can save SKILL.md — an agent's `save_doc` included — can paste an
 * approval-shaped comment. So an approval is accepted only when the history
 * entry that introduced it is an approval WRITE — the daemon-stamped commit
 * message `parseApprovalCommitMessage` recognizes, surfaced as
 * `kind: "approval"` with decision "approved". A marker whose introducing
 * version is an ordinary save, or whose walk cannot decide (history
 * unavailable, a version unreadable, older than `APPROVAL_WALK_LIMIT`
 * versions), is ignored — never trusted on its `payload.versionId` — and the
 * next-newest candidate is tried. Counted as `skills.approval.unverified`.
 *
 * That is `approvalTrust: "history"`, the cloud host's rule and the default.
 * The local tier passes `"marker"` (D11/ADR-007: local approvals are
 * self-asserted markers), which drops ONLY the approval-write check, so an
 * approval that arrived by sync from another host counts on this device.
 * See `SkillApprovalTrust`.
 *
 * An approval without a recorded `payload.versionId` is skipped, as before.
 *
 * AN AUTHOR MUST APPROVE (#887 spec D10.4). An approval stamped
 * `payload.seat === "reviewer"` (a Reviewer-seat member of the owning tenant,
 * stamped by the cloud host at approval time) is recorded and shown, but it
 * never satisfies this gate: it is skipped like "changes requested". `seat`
 * is also part of the approval's generation, so a stamp stripped from the
 * marker by a later save no longer matches the approval write that inserted
 * it, and the walk lands on the stripping save instead — not an approval
 * write, so strict (`"history"`) trust refuses it.
 */
export async function resolveApprovedSkillVersion(
  store: DocStore,
  opts: { approvalTrust?: SkillApprovalTrust } = {}
): Promise<DocResult<ApprovedSkillVersion | null>> {
  const trust: SkillApprovalTrust = opts.approvalTrust ?? "history";
  const read = await store.read(SKILL_DOC_PATH);
  if (!read.ok) return read.error.code === "not_found" ? { ok: true, value: null } : read;
  if (read.value.encoding !== "text") return { ok: true, value: null };
  if (
    read.value.degradedCount > 0 ||
    read.value.duplicateIdCount > 0 ||
    hasUnclosedCanonicalMarker(read.value.content)
  ) {
    increment("skills.approval.unverified");
    return { ok: true, value: null };
  }
  const candidates: Array<{
    generation: ApprovalGeneration;
    by: string;
    at: string;
    rank: number;
    order: number;
  }> = [];
  read.value.markers.forEach((marker, order) => {
    if (marker.type !== "approval") return;
    const payload = marker.payload as ApprovalPayload;
    if (payload?.decision !== "approved") return;
    // D10.4: a reviewer's approval is "reviewed, awaiting an author", never
    // an approval for the install gate.
    if (payload.seat !== undefined) return;
    if (typeof payload.versionId !== "string" || payload.versionId === "") return;
    const at = marker.timestamp ?? "";
    const atMs = Date.parse(at);
    candidates.push({
      generation: approvalGeneration(marker),
      by: marker.author ?? "",
      at,
      // An unparsable timestamp ranks below any real one.
      rank: Number.isFinite(atMs) ? atMs : Number.NEGATIVE_INFINITY,
      order,
    });
  });
  // Newest first; a tie keeps the later marker in document order first.
  candidates.sort((a, b) => (b.rank !== a.rank ? (b.rank > a.rank ? 1 : -1) : b.order - a.order));
  const walker = createSkillHistoryWalker(store);
  for (const candidate of candidates) {
    const pinned = await approvalCommit(walker, candidate.generation, trust);
    if (pinned === null) {
      increment("skills.approval.unverified");
      continue;
    }
    return { ok: true, value: { versionId: pinned, by: candidate.by, at: candidate.at } };
  }
  return { ok: true, value: null };
}

/**
 * A History row as the approval walk reads it. `kind: "deleted"` (#1648) is
 * a version that deleted SKILL.md: it is never an approval write, and its
 * text reads as absent, so the walk stops there undecided — as it did for the
 * same row before the kind existed.
 */
type SkillHistoryItem = { versionId: string; kind?: "approval" | "deleted"; decision?: string };

/**
 * The immutable identity of one approval DECISION generation. Fields that can
 * change without making a new decision (note, replies, placement and display
 * status) stay out; fields stamped by the decision itself all participate.
 */
interface ApprovalGeneration {
  id: string;
  principalId?: string;
  principalKind?: Annotation["principalKind"];
  author: string | null;
  timestamp?: string;
  decision: ApprovalPayload["decision"];
  contentHash: string;
  versionId?: string;
  /** D10.4: stamped by the decision itself, so a later strip is a new generation. */
  seat?: ApprovalPayload["seat"];
}

function approvalGeneration(marker: Annotation): ApprovalGeneration {
  const payload = marker.payload as ApprovalPayload;
  return {
    id: marker.id,
    ...(marker.principalId === undefined ? {} : { principalId: marker.principalId }),
    ...(marker.principalKind === undefined ? {} : { principalKind: marker.principalKind }),
    author: marker.author,
    ...(marker.timestamp === undefined ? {} : { timestamp: marker.timestamp }),
    decision: payload.decision,
    contentHash: payload.contentHash,
    ...(payload.versionId === undefined ? {} : { versionId: payload.versionId }),
    ...(payload.seat === undefined ? {} : { seat: payload.seat }),
  };
}

function sameApprovalGeneration(left: ApprovalGeneration, right: ApprovalGeneration): boolean {
  return left.id === right.id &&
    left.principalId === right.principalId &&
    left.principalKind === right.principalKind &&
    left.author === right.author &&
    left.timestamp === right.timestamp &&
    left.decision === right.decision &&
    left.contentHash === right.contentHash &&
    left.versionId === right.versionId &&
    left.seat === right.seat;
}

type ApprovalGenerationPresence = "present" | "absent" | "ambiguous";

function hasUnclosedCanonicalMarker(text: string): boolean {
  let position = 0;
  while (position < text.length) {
    const open = text.indexOf("<!--", position);
    if (open < 0) return false;
    const close = text.indexOf("-->", open + 4);
    if (close < 0) {
      return text.slice(open + 4).trimStart().startsWith(DRAFTMESH_MARKER_TOKEN);
    }
    position = close + 3;
  }
  return false;
}

function approvalGenerationPresence(text: string, generation: ApprovalGeneration): ApprovalGenerationPresence {
  const parsed = parseMarkers(text);
  if (
    parsed.degradedCount > 0 ||
    parsed.duplicateIdCount > 0 ||
    hasUnclosedCanonicalMarker(text)
  ) return "ambiguous";
  const sameId = parsed.annotations.filter((marker) => marker.id === generation.id);
  if (sameId.length > 1) return "ambiguous";
  if (sameId.length === 0) return "absent";
  const marker = sameId[0]!;
  if (marker.type !== "approval") return "absent";
  return sameApprovalGeneration(approvalGeneration(marker), generation) ? "present" : "absent";
}

/**
 * SKILL.md's history, newest-first, paged lazily and shared across every
 * candidate of one resolve (each version's text read at most once).
 */
function createSkillHistoryWalker(store: DocStore) {
  const items: SkillHistoryItem[] = [];
  let cursor: string | null = null;
  let exhausted = false;
  let failed = false;
  let requests = 0;
  const seenCursors = new Set<string>();
  const texts = new Map<string, string | null>();
  return {
    /** The i-th newest item; `undefined` past the end, `null` when the walk failed. */
    async item(i: number): Promise<SkillHistoryItem | undefined | null> {
      while (
        i >= items.length &&
        !exhausted &&
        !failed &&
        items.length < APPROVAL_WALK_LIMIT &&
        requests < APPROVAL_WALK_REQUEST_LIMIT
      ) {
        if (cursor !== null) {
          if (seenCursors.has(cursor)) {
            failed = true;
            break;
          }
          seenCursors.add(cursor);
        }
        let page: Awaited<ReturnType<DocStore["history"]>>;
        try {
          page = await store.history(SKILL_DOC_PATH, { pageSize: APPROVAL_WALK_PAGE, cursor });
          requests += 1;
        } catch {
          failed = true;
          break;
        }
        if (!page.ok) {
          failed = true;
          break;
        }
        const remaining = APPROVAL_WALK_LIMIT - items.length;
        if (page.value.items.length > remaining) {
          failed = true;
          break;
        }
        items.push(...page.value.items);
        cursor = page.value.nextCursor;
        if (cursor === null) exhausted = true;
      }
      if (i < items.length && i < APPROVAL_WALK_LIMIT) return items[i];
      return exhausted ? undefined : null;
    },
    /** SKILL.md's text at `versionId`, or null when unreadable. */
    async text(versionId: string): Promise<string | null> {
      if (texts.has(versionId)) return texts.get(versionId) ?? null;
      const version = await store.readVersion(SKILL_DOC_PATH, versionId).catch(() => null);
      const text = version !== null && version.ok && version.value.encoding === "text" ? version.value.content : null;
      texts.set(versionId, text);
      return text;
    },
  };
}

/**
 * The SKILL.md version that inserted one exact approval decision generation.
 * A later decision may reuse the marker id; note/reply/placement/display-only
 * edits do not create a generation. Under `"history"`,
 * only when that version is an approval write recording "approved" (F8);
 * under `"marker"`, whatever kind of commit it is (a sync, a plain save).
 * Null when the walk cannot say, and under `"history"` when the inserting
 * version is not an approval write.
 */
async function approvalCommit(
  walker: ReturnType<typeof createSkillHistoryWalker>,
  generation: ApprovalGeneration,
  trust: SkillApprovalTrust
): Promise<string | null> {
  let oldestWith: SkillHistoryItem | null = null;
  for (let i = 0; ; i += 1) {
    const item = await walker.item(i);
    if (item === null) return null; // cannot decide
    if (item === undefined) break; // the whole history carries it: the first version inserted it
    const text = await walker.text(item.versionId);
    if (text === null) return null;
    const presence = approvalGenerationPresence(text, generation);
    if (presence === "ambiguous") return null;
    if (presence === "absent") break;
    oldestWith = item;
  }
  if (oldestWith === null) return null;
  if (trust === "marker") return oldestWith.versionId;
  return oldestWith.kind === "approval" && oldestWith.decision === "approved" ? oldestWith.versionId : null;
}

function tooLarge(): DocError {
  return {
    code: "payload_too_large",
    limitMb: Math.round(MAX_PACKAGE_BYTES / (1024 * 1024)),
    detail: "This workspace is too large to package as a skill.",
  };
}

/**
 * Parse `POST …/install-skill`'s body. Deliberately here rather than in
 * `parse.ts`: the target ids are validated against the seam's own answer a
 * moment later, so the shape check and the id check stay in one file.
 *
 * Strict, like every other body parser on this daemon: an unknown key, a
 * non-array `targets`, an empty list or a non-string element is a 400 rather
 * than a silently narrowed request.
 */
export function parseInstallSkillBody(
  raw: unknown
): DocResult<{ targets: string[]; force?: boolean; expectDigest?: string }> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, error: { code: "bad_request" } };
  }
  const body = raw as Record<string, unknown>;
  for (const key of Object.keys(body)) {
    if (key !== "targets" && key !== "force" && key !== "expectDigest") return { ok: false, error: { code: "bad_request" } };
  }
  // Issue #707 D6: `force` replaces a harness copy that differs from a
  // SHARED-IN skill's package (the reach branch keeps it otherwise). A
  // non-boolean is a 400 like every other wrong-typed field.
  const force = body["force"];
  if (force !== undefined && typeof force !== "boolean") {
    return { ok: false, error: { code: "bad_request" } };
  }
  // Issue #1090: the package digest the person opted in to (shared-in only).
  const expectDigest = body["expectDigest"];
  if (expectDigest !== undefined && (typeof expectDigest !== "string" || expectDigest === "")) {
    return { ok: false, error: { code: "bad_request" } };
  }
  const targets = body["targets"];
  if (!Array.isArray(targets) || targets.length === 0) {
    return { ok: false, error: { code: "bad_request" } };
  }
  const out: string[] = [];
  for (const entry of targets) {
    if (typeof entry !== "string" || entry === "") {
      return { ok: false, error: { code: "bad_request" } };
    }
    if (!out.includes(entry)) out.push(entry);
  }
  return {
    ok: true,
    value: {
      targets: out,
      ...(force !== undefined ? { force } : {}),
      ...(expectDigest !== undefined ? { expectDigest } : {}),
    },
  };
}
