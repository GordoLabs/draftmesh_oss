// ---------------------------------------------------------------------------
// The reviewer strip (issue #209, specs/reviewer-status-design.md D3) — one
// plain-English line per reviewer, under the approval controls in the
// document header. Dana's vocabulary, verbatim:
//
//   Raj · invited 2 days ago, not opened
//   Priya · opened yesterday, no comment
//   Legal · approved v3 · content changed since
//
// Presentational by construction, like ApprovalControls: it takes rows and
// renders them. No fetching, no hooks beyond the expand toggle. Rows arrive
// already sorted (open asks first, least-progressed first, then name) from
// the shared contract comparator; this component never re-orders them.
//
// Attacker-controllable text (display names, guest labels, request author
// stamps) is rendered as React text only — never innerHTML.
// ---------------------------------------------------------------------------

import { useState, type JSX } from "react";
import { signoffStanding } from "@draftmesh/contracts";
import type { ReviewerStatusRow } from "@draftmesh/contracts";
import { formatWhen, formatWhenZoned } from "@draftmesh/engine/history/labels";
import { approvalVersionOrdinal, type OrdinalVersion } from "../workspaces/approval-version-ordinal";
import {
  nameMatchesPendingGrantee,
  pendingGranteesFrom,
} from "../workspaces/signoff-identity";

/** Rows shown before the strip collapses to a summary line. */
export const REVIEWER_STRIP_COLLAPSE_AT = 5;

export interface ReviewerStatusStripProps {
  rows: ReviewerStatusRow[];
  /**
   * The loaded history, when the caller has it, so a decision can say "v3"
   * the way the approval badge does. Absent ⇒ no ordinal, never a guess.
   */
  history?: { versions: readonly OrdinalVersion[]; complete: boolean };
  /** Injectable clock for tests; defaults to Date.now(). */
  now?: number;
}

function when(iso: string | null, now: number, zoned = false): string | null {
  if (iso === null) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return zoned ? formatWhenZoned(ms, now) : formatWhen(ms, now);
}

function reachLabel(row: ReviewerStatusRow): string | null {
  // Only worth saying when it is the ONLY way they reach the document and it
  // is not the obvious one — "via Legal" tells the owner why a name they
  // never shared with is on the list.
  const groups = row.reach.filter((r): r is { group: string } => typeof r !== "string");
  const others = row.reach.filter((r) => typeof r === "string" && r !== "request");
  if (groups.length > 0 && others.length === 0) return `via ${groups.map((g) => g.group).join(", ")}`;
  if (row.reach.length === 1 && row.reach[0] === "workspace") return "whole workspace";
  return null;
}

/**
 * The status phrase — the part after the name. Exported so the wording can
 * be pinned in tests without rendering.
 */
export function reviewerLine(
  row: ReviewerStatusRow,
  opts: {
    now: number;
    ordinal: number | null;
    /**
     * Issue #471 D4: the name-only ask's name matches a PENDING grantee on
     * the same page — someone this document is shared with whose invitation
     * no account has claimed yet. They DO have access; the ask just has no
     * account to reach, so "doesn't match anyone with access" would be false.
     */
    pendingGrantee?: boolean;
  }
): string {
  const parts: string[] = [];
  if (!row.resolvable) {
    return opts.pendingGrantee === true
      ? "asked to sign off by name — they haven't opened this document yet, so the ask can't reach them"
      : "asked to sign off — this name doesn't match anyone with access";
  }
  if (row.decided !== null) {
    // ADR-008 Amendment (2026-09-06) §B: an external decision says so.
    // #887 D10: a Reviewer-seat approval is "reviewed", never "approved" —
    // the document awaits an author's approval.
    const verb =
      (row.decided.decision === "approved"
        ? row.decided.reviewer === true
          ? "reviewed"
          : "approved"
        : "requested changes") + (row.decided.external ? " (external)" : "");
    const v = opts.ordinal === null ? "" : ` v${opts.ordinal}`;
    // #740 D12: a decision's time of day names its zone, as History's does.
    const at = when(row.decided.at, opts.now, true);
    parts.push(`${verb}${v}${at === null ? "" : ` · ${at}`}`);
    if (row.decided.stale) parts.push("content changed since");
    return parts.join(" · ");
  }
  if (row.commented !== null) {
    const n = row.commented.count;
    const at = when(row.commented.lastAt, opts.now);
    parts.push(`commented${n > 1 ? ` (${n})` : ""}${at === null ? "" : ` · last ${at}`}`);
    if (row.request !== null && row.request.open) parts.push("sign-off still open");
    return parts.join(" · ");
  }
  if (row.opened !== null) {
    const at = when(row.opened.lastAt, opts.now);
    const times = row.opened.count > 1 ? ` (${row.opened.count}×)` : "";
    parts.push(`opened${times}${at === null ? "" : ` ${at}`}, no comment`);
    if (row.request !== null && row.request.open) parts.push("sign-off still open");
    return parts.join(" · ");
  }
  const invitedAt = when(row.invitedAt, opts.now);
  const asked = row.request !== null && row.request.open;
  parts.push(
    `${asked ? "asked to sign off" : "invited"}${invitedAt === null ? "" : ` ${invitedAt}`}, not opened`
  );
  return parts.join(" · ");
}

function summaryLine(rows: ReviewerStatusRow[]): string {
  const total = rows.length;
  const notOpened = rows.filter((r) => r.status === "invited").length;
  const decided = rows.flatMap((r) => (r.decided === null ? [] : [r.decided]));
  // #887 D10: reviewer-stamped approvals are counted apart, as "reviewed".
  const reviewed = decided.filter((d) => d.decision === "approved" && d.reviewer === true).length;
  const approved = decided.filter(
    (d) => d.decision === "approved" && d.reviewer !== true && !d.external
  ).length;
  const approvedExternal = decided.filter(
    (d) => d.decision === "approved" && d.reviewer !== true && d.external
  ).length;
  const changes = decided.filter((d) => d.decision === "changes_requested").length;
  const bits = [`${total} ${total === 1 ? "reviewer" : "reviewers"}`];
  if (notOpened > 0) bits.push(`${notOpened} not opened`);
  if (approved > 0) bits.push(`${approved} approved`);
  if (approvedExternal > 0) bits.push(`${approvedExternal} approved (external)`);
  if (reviewed > 0) bits.push(`${reviewed} reviewed`);
  if (changes > 0) bits.push(`${changes} requested changes`);
  // The one aggregate rule (ADR-008 Amendment 2026-09-06 §B, #887 D10.1).
  const standing = signoffStanding(decided);
  if (standing === "awaiting_internal") bits.push("awaiting an internal sign-off");
  if (standing === "awaiting_author") bits.push("awaiting an author's approval");
  return bits.join(" · ");
}

export function ReviewerStatusStrip(props: ReviewerStatusStripProps): JSX.Element | null {
  const { rows } = props;
  const now = props.now ?? Date.now();
  const [expanded, setExpanded] = useState(false);
  if (rows.length === 0) return null;
  const collapsed = rows.length > REVIEWER_STRIP_COLLAPSE_AT && !expanded;
  // Issue #471 D4: the evidence for "has access, no account yet" is on this
  // same page — the pending grantees' own rows.
  const pending = pendingGranteesFrom(rows);

  return (
    <div data-dm-reviewers className="flex flex-col gap-0.5 text-xs text-zinc-600">
      <div className="flex items-center gap-2">
        <span className="font-medium text-zinc-700">Reviewers</span>
        {rows.length > REVIEWER_STRIP_COLLAPSE_AT ? (
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={!collapsed}
            className="rounded px-1 text-[11px] text-zinc-500 underline hover:text-zinc-800 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
          >
            {collapsed ? "Show all" : "Show fewer"}
          </button>
        ) : null}
      </div>
      {collapsed ? (
        <p data-dm-reviewers-summary>{summaryLine(rows)}</p>
      ) : (
        <ul className="flex flex-col gap-0.5">
          {rows.map((row) => {
            const ordinal =
              row.decided !== null && row.decided.versionId !== null && props.history !== undefined
                ? approvalVersionOrdinal(
                    props.history.versions,
                    props.history.complete,
                    row.decided.versionId
                  )
                : null;
            const reach = reachLabel(row);
            return (
              <li
                key={row.key}
                data-dm-reviewer-row
                data-dm-reviewer-status={row.status}
                data-dm-reviewer-kind={row.kind}
                className={row.resolvable ? "" : "text-amber-800"}
              >
                <span className="font-medium text-zinc-800">{row.name}</span>
                {reach !== null ? <span className="text-zinc-400"> ({reach})</span> : null}
                <span> · </span>
                <span>
                  {reviewerLine(row, {
                    now,
                    ordinal,
                    pendingGrantee:
                      !row.resolvable && nameMatchesPendingGrantee(row.name, pending),
                  })}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
