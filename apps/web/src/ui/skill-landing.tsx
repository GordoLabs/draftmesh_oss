// The skill workspace's landing body (issue #257, D3 / D6 — prototype screen 4).
//
// Three cards and an action row:
//
//   CATALOG — `name` and `description` exactly as a harness would load them
//     from `SKILL.md`'s frontmatter. Verbatim, never re-derived: the skill's
//     real name is that `name`, not the workspace's display name, and the two
//     disagreeing is ADVICE (`skillNameMismatchAdvice`), never a failure.
//
//   CHECK — the daemon's verdict from the engine's `validateSkillFolder`. The
//     web NEVER re-runs the check: it needs the file text, which the map does
//     not carry, and a second implementation would drift from the one that
//     gates export. When the host supplied no facts the card says "not checked
//     here" — absent is not "valid" (the #211 scar: a gap list that denies in
//     the reassuring direction is worse than no list).
//
//   FILES — the map's own document rows, so the skill's shape is visible
//     without walking the tree.
//
// The action row is Export. Export's 422 is a result, not an error: the
// problem list replaces the download.
//
// Issue #262 makes Python and shell helpers ordinary listable, syncable text
// documents. The declaration below names that supported set exactly and keeps
// the honest warning for every still-unregistered file.

import { useState, type JSX } from "react";
import type {
  SkillCatalog,
  SkillInstallGate,
  SkillProblem,
  WorkspaceMapFacts,
} from "@draftmesh/contracts";
import type { DaemonRequest } from "../connection/connection-store";
import {
  skillNameMismatchAdvice,
  downloadSkillExport,
  type SkillExportOutcome,
} from "../workspaces/skill-actions";
import type { MapDoc } from "../workspaces/workspace-map-store";
import { localDateKey } from "../workspaces/signoff-due-date";

const CARD = "mb-4 rounded-lg border border-zinc-200 bg-white px-4 py-3";
const CARD_TITLE = "dm-section-label";

/**
 * D3's declaration. Python and shell helpers are ordinary stored docs; the
 * remaining unsupported files still need an honest export explanation.
 */
export const UNLISTED_FILES_CLOUD_COPY =
  "Python (.py) and shell (.sh) helpers are saved with this skill. A file type DraftMesh doesn't recognize is not kept in the workspace, so this export can't include it.";

export const SKILL_GATE_LOCKED_COPY = "Your organization requires approved skills";

const GATE_WORD: Record<SkillInstallGate, string> = { latest: "Latest", approved: "Approved only" };

/**
 * `YYYY-MM-DD` of an ISO instant in the viewer's LOCAL calendar (issue #1158 —
 * not the UTC day), or the raw text when it does not parse. A date-only value
 * is already a calendar day (parsing it as UTC midnight would shift it back a
 * day west of UTC), so it is returned as written.
 */
export function isoDay(iso: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? iso : localDateKey(t);
}

/**
 * Issue #707 (D9): which version installs, exports and syncs. "Latest" ships
 * the files as they are; "Approved only" ships the workspace at the version of
 * the latest approval on SKILL.md. When the organization requires approval the
 * control is locked on "Approved only" and says so.
 */
function InstallGateCard(props: {
  facts: NonNullable<WorkspaceMapFacts["skillInstall"]>;
  /** The row's own gate, fresher than the map's after a PATCH. */
  gate: SkillInstallGate | undefined;
  onSetGate?: ((gate: SkillInstallGate) => void | Promise<void>) | undefined;
}): JSX.Element {
  const [busy, setBusy] = useState(false);
  // The host's `required` is true when the gate is "approved" OR the org
  // requires it (map-facts.ts). Only the second is a lock, and the host says
  // which on its own field: `orgRequired`. Inferring it from `gate` missed an
  // owner whose own "approved" sat under an org requirement — the control
  // stayed switchable and the lock copy never showed.
  const required = props.facts.orgRequired;
  const chosen = props.gate ?? props.facts.gate;
  const effective: SkillInstallGate = required ? "approved" : chosen;
  const approved = props.facts.approved;

  async function choose(next: SkillInstallGate): Promise<void> {
    if (props.onSetGate === undefined || next === chosen) return;
    setBusy(true);
    try {
      await props.onSetGate(next);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className={CARD} aria-label="Install gate">
      <h3 className={CARD_TITLE}>Install gate</h3>
      <p className="mt-0.5 text-[12px] text-zinc-500">
        Which version of this skill installs, exports and syncs.
      </p>
      {props.onSetGate !== undefined || required ? (
        <div role="group" aria-label="Install gate" className="mt-2 flex gap-1.5">
          {(["latest", "approved"] as const).map((gate) => (
            <button
              key={gate}
              type="button"
              aria-pressed={effective === gate}
              disabled={required || busy || props.onSetGate === undefined}
              onClick={() => void choose(gate)}
              data-dm-skill-gate-option={gate}
              className={`rounded border px-2.5 py-1 text-[12px] font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:opacity-60 ${
                effective === gate
                  ? "border-zinc-800 bg-zinc-800 text-white"
                  : "border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-50"
              }`}
            >
              {GATE_WORD[gate]}
            </button>
          ))}
        </div>
      ) : (
        <p data-dm-skill-gate-state={effective} className="mt-2 text-[13px] text-zinc-700">
          Installs: {GATE_WORD[effective]}
        </p>
      )}
      {required ? (
        <p data-dm-skill-gate-locked className="mt-2 text-[12px] text-zinc-600">
          {SKILL_GATE_LOCKED_COPY}
        </p>
      ) : null}
      <p data-dm-skill-approved className="mt-2 text-[12px] text-zinc-600">
        {approved !== null
          ? `Approved version: ${approved.versionId.slice(0, 8)} by ${approved.by} on ${isoDay(approved.at)}`
          : "No approved version — request sign-off on SKILL.md"}
      </p>
    </section>
  );
}

export const SKILL_NOT_CHECKED_COPY =
  "This host hasn't reported a check for this skill yet. Export runs the check itself.";

function ProblemList(props: { problems: readonly SkillProblem[] }): JSX.Element {
  return (
    <ul className="m-0 mt-2 list-none space-y-1.5 p-0">
      {props.problems.map((problem, i) => (
        <li key={`${problem.code}-${i}`} data-dm-skill-problem={problem.code} className="flex gap-2 text-[13px] text-zinc-700">
          <span aria-hidden="true" className="text-amber-600">
            •
          </span>
          <span>
            {problem.message}
            {problem.path !== undefined ? (
              <span className="ml-1 font-mono text-[12px] text-zinc-500">{problem.path}</span>
            ) : null}
          </span>
        </li>
      ))}
    </ul>
  );
}

export function SkillLanding(props: {
  ws: string;
  /** The workspace's display name — only ever compared with the skill's name. */
  workspaceName: string;
  /** The catalog + verdict from the map root's facts. Absent ⇒ not known here. */
  skill?: SkillCatalog | undefined;
  /** The root scope's documents, for the Files card. */
  docs: readonly MapDoc[];
  request: DaemonRequest;
  onOpenDoc: (path: string) => void;
  /** Issue #707: the install-gate facts off the map root. Absent ⇒ no gate card. */
  skillInstall?: WorkspaceMapFacts["skillInstall"];
  /** Issue #707: the row's own gate (fresher than the map right after a set). */
  installGate?: SkillInstallGate | undefined;
  /** Issue #707: set the gate. Absent (not the owner) ⇒ the state is read-only. */
  onSetInstallGate?: ((gate: SkillInstallGate) => void | Promise<void>) | undefined;
}): JSX.Element {
  const [exported, setExported] = useState<SkillExportOutcome | null>(null);
  const [exporting, setExporting] = useState(false);
  const skill = props.skill;
  const advice =
    skill !== undefined ? skillNameMismatchAdvice(props.workspaceName, skill.name) : null;

  async function exportSkill(): Promise<void> {
    setExporting(true);
    const outcome = await downloadSkillExport(props.request, props.ws, skill?.name ?? props.workspaceName);
    setExporting(false);
    setExported(outcome);
  }

  return (
    <div data-dm-skill-landing>
      <section className={CARD} aria-label="Catalog">
        <h3 className={CARD_TITLE}>Catalog</h3>
        <p className="mt-0.5 text-[12px] text-zinc-500">Exactly what a harness loads at session start.</p>
        {skill === undefined ? (
          <p className="mt-2 text-[13px] text-zinc-500">{SKILL_NOT_CHECKED_COPY}</p>
        ) : (
          <dl className="mt-2 space-y-1 text-[13px] leading-5">
            <div className="flex gap-2">
              <dt className="shrink-0 font-mono text-zinc-500">name:</dt>
              <dd data-dm-skill-name className="m-0 font-mono text-zinc-900">
                {skill.name ?? <span className="italic text-zinc-400">missing</span>}
              </dd>
            </div>
            <div className="flex gap-2">
              <dt className="shrink-0 font-mono text-zinc-500">description:</dt>
              <dd className="m-0 text-zinc-800">
                {skill.description ?? <span className="italic text-zinc-400">missing</span>}
              </dd>
            </div>
          </dl>
        )}
        {advice !== null ? (
          <p data-dm-skill-name-advice className="mt-2 text-[12px] text-zinc-500">
            {advice}
          </p>
        ) : null}
      </section>

      <section className={CARD} aria-label="Check">
        <div className="flex items-center justify-between gap-2">
          <h3 className={CARD_TITLE}>Check</h3>
          {skill === undefined ? (
            <span data-dm-skill-verdict="unknown" className="rounded-full border border-zinc-300 px-2 py-0.5 text-[12px] text-zinc-600">
              Not checked here
            </span>
          ) : skill.ok ? (
            <span data-dm-skill-verdict="ok" className="rounded-full border border-emerald-300 bg-emerald-50 px-2 py-0.5 text-[12px] font-medium text-emerald-800">
              ✓ Valid skill
            </span>
          ) : (
            <span data-dm-skill-verdict="problems" className="rounded-full border border-amber-300 bg-amber-50 px-2 py-0.5 text-[12px] font-medium text-amber-900">
              {skill.problems.length} {skill.problems.length === 1 ? "problem" : "problems"}
            </span>
          )}
        </div>
        {skill === undefined ? (
          <p className="mt-2 text-[13px] text-zinc-500">{SKILL_NOT_CHECKED_COPY}</p>
        ) : skill.problems.length > 0 ? (
          <ProblemList problems={skill.problems} />
        ) : (
          <p className="mt-2 text-[13px] text-zinc-600">
            This folder is the Agent Skills layout a harness expects. Export writes it as it is, with
            DraftMesh comments stripped.
          </p>
        )}
      </section>

      {props.skillInstall !== undefined ? (
        <InstallGateCard
          facts={props.skillInstall}
          gate={props.installGate}
          onSetGate={props.onSetInstallGate}
        />
      ) : null}

      <div className="mb-4 flex flex-wrap items-start gap-3">
        <button
          type="button"
          disabled={exporting}
          onClick={() => void exportSkill()}
          className="rounded bg-zinc-900 px-3 py-1.5 text-[13px] font-medium text-white hover:bg-zinc-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:opacity-60"
        >
          {exporting ? "Exporting…" : "Export skill"}
        </button>
        <span className="text-[11px] text-zinc-500">
          Export runs the check first; a failing skill lists its problems instead.
        </span>
      </div>

      {exported !== null ? (
        exported.ok ? (
          <div
            role="status"
            data-dm-skill-exported
            className="mb-4 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-[13px] text-emerald-900"
          >
            Exported <span className="font-mono">{exported.filename}</span> — markers stripped.
          </div>
        ) : (
          <div
            role="alert"
            data-dm-skill-export-failed={exported.kind}
            className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[13px] text-amber-900"
          >
            <p>{exported.message}</p>
            {exported.kind === "invalid" && exported.problems.length > 0 ? (
              <ProblemList problems={exported.problems} />
            ) : null}
          </div>
        )
      ) : null}

      <section className={CARD} aria-label="Files">
        <h3 className={CARD_TITLE}>Files</h3>
        <p className="mt-2 text-[13px] text-zinc-500" data-dm-skill-unlisted-note>
          {UNLISTED_FILES_CLOUD_COPY}
        </p>
        {props.docs.length === 0 ? (
          <p className="mt-2 text-[13px] text-zinc-500">No documents yet.</p>
        ) : (
          <ul className="m-0 mt-2 list-none p-0">
            {props.docs.map((doc) => (
              <li key={doc.path} className="border-b border-zinc-100 py-1.5 last:border-b-0">
                <button
                  type="button"
                  onClick={() => props.onOpenDoc(doc.path)}
                  className="rounded text-left font-mono text-[13px] text-zinc-800 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
                >
                  {doc.path}
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
