// "Waiting on you" — the desktop landing's first section (epic #406, Phase 2).
//
// The same partition the phone's queue and the ⌘K palette already render,
// given the room a landing page has: who, what they did, which document, and
// the ONE button that finishes it. It is the answer to "why did I open this
// workspace", which is why it sits above everything else on the page and
// disappears completely at zero — an empty "Waiting on you · 0" panel is a
// daily reminder that there is nothing to remind you of (spec: "count > 0;
// never an empty panel").
//
// ---------------------------------------------------------------------------
// ONE ROW, ONE BUTTON.
//
// Every row here is already a task addressed to this person, so the row does
// not offer a menu of things they might do with it — it offers the verb that
// clears it, chosen from the lane. Every button lands in the DOCUMENT at the
// marker (the shell's deep-link path), because none of these acts can be
// performed honestly from a list: approving without reading the version,
// answering without the question's context, accepting a suggestion whose
// surrounding paragraph you cannot see. The button is a doorway, not a
// shortcut, and its label says which door.
// ---------------------------------------------------------------------------

import type { JSX } from "react";
import { isGuestPrincipalId } from "@draftmesh/contracts";
import type {
  InboxItem,
  InboxLane,
  WaitingOnOthersItem,
} from "../inbox/inbox-partition";
import { itemAct, itemActor, itemAtRiskLine, questionFirstLine, subjectRecord } from "../inbox/inbox-item-view";
import { formatRelativeTime, relativeTimeTitle } from "./relative-time";
import { dueDateLabel, dueState, sortByDueDate } from "../workspaces/signoff-due-date";
import { NEEDS_YOU_REASONS } from "../workspaces/needs-you";

/**
 * The rows this section renders, and the number the header badge prints.
 *
 * ONE function so the badge and the section can never disagree: a "3" on the
 * workspace button beside a section listing four rows is the kind of small
 * lie that costs a user their trust in every other number on the page.
 */
export function waitingItems(items: readonly InboxItem[]): InboxItem[] {
  // Issue #469 (spec §3): rows with a due date first, earliest due first —
  // overdue leads — then everything else in the partition's own order. A sort
  // never changes the count, so the badge reading this same function is safe.
  return sortByDueDate(
    items.filter((item) => NEEDS_YOU_REASONS.has(item.reason)),
    (item) => item.dueDate ?? null
  );
}

// ---------------------------------------------------------------------------
// The rows (issue #1203 U4). The shell computes `waitingRows` ONCE and hands
// the same array to the badge, the bell and this section, so the three can
// never disagree (Invariant 1 restated).
// ---------------------------------------------------------------------------

/** A "Waiting on you" row: a marker item. */
export type WaitingRow = InboxItem;

/** THE rows — `waitingItems`. Called once by the shell; its length is the badge. */
export function waitingRows(items: readonly InboxItem[]): WaitingRow[] {
  return waitingItems(items);
}

/** The verb on the row's single button. */
export interface WaitingAction {
  label: string;
}

/**
 * The button for a lane.
 *
 * ONE STYLE FOR EVERY ROW (#768). Sign-off used to be a filled primary button
 * and the other lanes an outline one; nothing on screen said why, so it read
 * as a rendering slip, and the filled buttons competed with the page's real
 * primary action (New document). The KIND is carried by the row's own text
 * ("requested your sign-off" vs "suggested an edit"), not the button.
 *
 * "Review…" rather than "Approve" — the ellipsis is the promise that pressing
 * it opens the document rather than deciding on the spot, and approving
 * without reading is exactly the habit the header's demand-gated control
 * exists to discourage.
 *
 * A VERSION ORDINAL ONLY WHEN ONE IS ALREADY KNOWN. The phone prints
 * "Review v41…" from its per-document history store; an ordinal is only honest
 * when it comes from a complete history, and this page fetches none per row.
 * So `ordinal` is printed only when the caller hands over an authoritative one
 * (a positive integer); otherwise the label stays "Review…" — never guessed,
 * and never derived from a `versionId`, which is a commit id, not a count.
 *
 * #1168: a question the answer door would refuse me (`answerable === false` —
 * it reached me by a name-only mention, say) reads "Reply": I can add to it,
 * not close it. Absent is unknown and keeps "Answer".
 */
export function waitingAction(
  lane: InboxLane,
  ordinal?: number | null,
  answerable?: boolean
): WaitingAction {
  switch (lane) {
    case "approval":
      return {
        label:
          typeof ordinal === "number" && Number.isInteger(ordinal) && ordinal > 0
            ? `Review v${ordinal}…`
            : "Review…",
      };
    case "question":
      return { label: answerable === false ? "Reply" : "Answer" };
    case "suggestion":
      return { label: "Review…" };
    case "comment":
      return { label: "Reply" };
  }
}

/**
 * Is the person this row names an external guest?
 *
 * ADR-008 §7: a guest comment is stamped `principalKind:"user"` with a
 * self-asserted name, and the only offline signal is the `gl_` principalId
 * namespace. Never inferred from the name.
 *
 * Asked of `subjectRecord` (#1167 D1) — the same record `itemActor` names —
 * so the meta line can never say "external guest" about somebody the row
 * does not name.
 */
export function isGuestItem(item: InboxItem): boolean {
  return isGuestPrincipalId(subjectRecord(item).principalId);
}

/**
 * The second line: where this is, and anything unusual about who.
 *
 * The path is the location, and it is the only thing always known. "external
 * guest" is appended when it applies because a request from outside the
 * organization is a different kind of ask from a colleague's, and the row's
 * name alone cannot carry that (a guest picks their own display name).
 *
 * Exported so the rule is assertable without a DOM.
 */
export function waitingMetaLine(item: InboxItem): string {
  return isGuestItem(item) ? `${item.docPath} · external guest` : item.docPath;
}

/**
 * The due line a row carries (issue #469): its text, and its state for the
 * colour and the test hook. Null when the row has no due date. Display only —
 * nothing on this page acts on "overdue" beyond saying so.
 */
export function waitingDueLine(
  dueDate: string | undefined,
  now: number
): { text: string; state: ReturnType<typeof dueState> } | null {
  if (dueDate === undefined) return null;
  return { text: dueDateLabel(dueDate, now), state: dueState(dueDate, now) };
}

export function DueChip(props: { dueDate: string | undefined; now: number }): JSX.Element | null {
  const due = waitingDueLine(props.dueDate, props.now);
  if (due === null) return null;
  return (
    <span
      data-dm-waiting-due={due.state}
      className={
        "shrink-0 whitespace-nowrap text-[12px] font-medium " +
        (due.state === "overdue"
          ? "text-red-700"
          : due.state === "due-today"
            ? "text-amber-700"
            : "text-zinc-600")
      }
    >
      {due.text}
    </span>
  );
}

/** One row's frame — shared with the Updates section (#1167). */
export const ROW =
  "flex items-center gap-3 rounded-xl border border-zinc-200 bg-white px-3 py-2 hover:border-zinc-300";

/** The one secondary style every row's action uses, whatever its lane (#768). */
export const WAITING_ACTION_BUTTON =
  "h-7 shrink-0 rounded-md border border-zinc-300 bg-white px-2.5 text-[12px] font-medium text-zinc-700 hover:border-zinc-400 hover:bg-zinc-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400";

export function WaitingSection(props: {
  /** The PARTITIONED inbox for the open workspace; filtered again here. */
  items: readonly InboxItem[];
  /**
   * #1203 U4: the shell's `waitingRows`, when it has computed them. Absent,
   * the rows are `waitingItems(items)`.
   */
  rows?: readonly WaitingRow[];
  /**
   * The document's own title, when the caller's doc list knows one. A caller
   * without titles hands back the basename — never an empty string, and never
   * the path, which already sits on line 2.
   */
  titleFor: (docPath: string) => string;
  /** The clock every relative time on this render is measured from. */
  now: number;
  /** Open the document AT this item's marker. */
  onOpen: (item: InboxItem) => void;
  /**
   * #768: an AUTHORITATIVE version ordinal for a sign-off row, when the caller
   * already holds one. No desktop caller does today, and none should fetch
   * history per row to get one — absent or null keeps the label "Review…".
   */
  ordinalFor?: (item: InboxItem) => number | null;
}): JSX.Element | null {
  const rows = props.rows ?? waitingItems(props.items);
  // Zero is not an empty state here: the section is simply not part of the
  // page. See the header comment.
  if (rows.length === 0) return null;

  return (
    <section aria-label="Waiting on you" data-dm-waiting-section className="mt-6">
      <h3 className="dm-section-label mb-1.5">
        {`Waiting on you · ${rows.length}`}
      </h3>
      <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
        {rows.map((row) => {
          const item = row;
          const actor = itemActor(item);
          const action = waitingAction(item.lane, props.ordinalFor?.(item) ?? null, item.answerable);
          const age = formatRelativeTime(item.at, props.now);
          return (
            <li key={item.id} data-dm-waiting-row={item.docPath} className={ROW}>
              {/* An unattributed row draws no disc (#765): a "?" face invents a
                  person the record does not have. The blank slot keeps the
                  row's text column aligned with its neighbours. */}
              {actor.subjectKind === "none" ? (
                <span aria-hidden="true" className="h-6 w-6 shrink-0" />
              ) : (
                <span
                  aria-hidden="true"
                  className={
                    "flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold " +
                    (actor.isAgent ? "bg-violet-100 text-violet-700" : "bg-zinc-200 text-zinc-600")
                  }
                >
                  {actor.initials}
                </span>
              )}
              <span className="min-w-0 flex-1">
                <span className="flex flex-wrap items-center gap-1.5 text-[13px] leading-tight text-zinc-700">
                  {/* The provenance subject (#765): the recorded name, or a
                      muted "Unattributed" — never "Someone". */}
                  {actor.subjectKind === "none" ? (
                    <span data-dm-unattributed="" className="text-zinc-500">
                      {actor.label}
                    </span>
                  ) : (
                    <b className="font-semibold text-zinc-900">{actor.label}</b>
                  )}
                  {actor.isAgent ? (
                    <span
                      aria-label="agent"
                      title="agent"
                      className="inline-flex shrink-0 items-center justify-center rounded border border-violet-200 bg-violet-100 px-1 text-[9px] font-semibold leading-4 text-violet-700"
                    >
                      AI
                    </span>
                  ) : null}
                  <span>{`${itemAct(item)} on`}</span>
                  <b className="font-semibold text-zinc-900">{props.titleFor(item.docPath)}</b>
                </span>
                {questionFirstLine(item.marker) !== null ? (
                  <span data-dm-question-line="" className="mt-0.5 block truncate text-[12px] leading-tight text-zinc-600">
                    {questionFirstLine(item.marker)}
                  </span>
                ) : null}
                <span className="mt-0.5 block truncate text-[12px] leading-tight text-zinc-500">
                  {waitingMetaLine(item)}
                </span>
                {/* #741 D9: whose sign-off this suggestion puts at risk — a
                    second meta line, no ordinal (Home's rule). */}
                {itemAtRiskLine(item, props.now) !== null ? (
                  <span
                    data-dm-waiting-at-risk
                    className="mt-0.5 block truncate text-[12px] leading-tight text-zinc-500"
                  >
                    {itemAtRiskLine(item, props.now)}
                  </span>
                ) : null}
              </span>
              <DueChip dueDate={item.dueDate} now={props.now} />
              {age === "" ? null : (
                <span
                  title={relativeTimeTitle(item.at, props.now)}
                  className="shrink-0 whitespace-nowrap text-[12px] text-zinc-500"
                >
                  {age}
                </span>
              )}
              <button
                type="button"
                onClick={() => props.onOpen(item)}
                data-dm-waiting-action={item.lane}
                className={WAITING_ACTION_BUTTON}
              >
                {action.label}
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

// ---------------------------------------------------------------------------
// "Waiting on others" (issue #469, spec owner-review-loop-design §4)
//
// The owner's half of the loop: what THIS PERSON started that is still open
// and waiting on someone else — sign-off asks they sent, questions they asked
// that nobody has answered, suggestions they made that nobody has decided.
// Directly under "Waiting on you", built from the same sweep (so the two can
// never disagree about a marker), and gone at zero for the same reason.
//
// ONE BUTTON, "Open", on every row: the owner has nothing to DO here — there is
// no nudge in this change — so the only honest verb is the doorway to the
// document at the marker.
// ---------------------------------------------------------------------------

/** The sentence after the document title: what is being waited for, from whom. */
export function othersWaitLine(item: WaitingOnOthersItem): string {
  const who = item.waitingOn;
  switch (item.lane) {
    case "approval":
      return who === null ? "Sign-off requested" : `Waiting on ${who} to sign off`;
    case "question":
      return who === null ? "Your question · not answered yet" : `Waiting on ${who} to answer`;
    case "suggestion":
      return who === null
        ? "Your suggestion · not decided yet"
        : `Waiting on ${who} to decide your suggestion`;
  }
}

export function WaitingOnOthersSection(props: {
  /** From `partitionWaitingOnOthers` — already ordered (due date, then newest). */
  items: readonly WaitingOnOthersItem[];
  titleFor: (docPath: string) => string;
  now: number;
  /** Open the document AT this row's marker. */
  onOpen: (item: WaitingOnOthersItem) => void;
  /** Phone-only wrapping and touch sizing; desktop keeps its compact rows. */
  presentation?: "desktop" | "phone";
  /**
   * #1167 D6: a workspace only the viewer can reach. There is no "other" to
   * wait on, so the list is headed "Still open"; the rows are unchanged.
   */
  solo?: boolean;
}): JSX.Element | null {
  if (props.items.length === 0) return null;
  const phone = props.presentation === "phone";
  const heading = props.solo === true ? "Still open" : "Waiting on others";
  return (
    <section
      aria-label={heading}
      data-dm-waiting-others-section
      data-dm-waiting-others-presentation={phone ? "phone" : "desktop"}
      className={phone ? "mt-6 px-4" : "mt-6"}
    >
      <h3 className="dm-section-label mb-1.5">
        {`${heading} · ${props.items.length}`}
      </h3>
      <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
        {props.items.map((item) => {
          const age = formatRelativeTime(item.at, props.now);
          return (
            <li
              key={item.id}
              data-dm-waiting-others-row={item.docPath}
              data-dm-waiting-others-lane={item.lane}
              data-dm-waiting-others-marker-id={item.marker.id}
              className={phone ? `${ROW} flex-wrap` : ROW}
            >
              <span className={phone ? "min-w-0 basis-full" : "min-w-0 flex-1"}>
                <span className="flex flex-wrap items-center gap-1.5 text-[13px] leading-tight text-zinc-700">
                  <b className="font-semibold text-zinc-900">{props.titleFor(item.docPath)}</b>
                  <span>{`· ${othersWaitLine(item)}`}</span>
                </span>
                {questionFirstLine(item.marker) !== null ? (
                  <span data-dm-question-line="" className={phone ? "mt-0.5 block whitespace-normal break-words text-[12px] leading-tight text-zinc-600" : "mt-0.5 block truncate text-[12px] leading-tight text-zinc-600"}>
                    {questionFirstLine(item.marker)}
                  </span>
                ) : null}
                <span className="mt-0.5 block truncate text-[12px] leading-tight text-zinc-500">
                  {item.docPath}
                </span>
              </span>
              <DueChip dueDate={item.dueDate} now={props.now} />
              {age === "" ? null : (
                <span
                  title={relativeTimeTitle(item.at, props.now)}
                  className="shrink-0 whitespace-nowrap text-[12px] text-zinc-500"
                >
                  {age}
                </span>
              )}
              <button
                type="button"
                onClick={() => props.onOpen(item)}
                className={phone ? `${WAITING_ACTION_BUTTON} ml-auto min-h-11 min-w-11` : WAITING_ACTION_BUTTON}
              >
                Open
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
