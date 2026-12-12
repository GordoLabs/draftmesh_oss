// "Updates" — news that concerns this person but asks nothing of them (#1167).
//
// An answer to a question I asked, a reply to one of my threads, a comment of
// mine whose paragraph was edited, and my own sign-off that the document has since
// moved past. None of these is a task, so none of them is counted by the
// "Waiting on you" badge; this section prints its own count, which is always
// the number of rows under it (spec D7), and it disappears at zero like its
// neighbours.
//
// ONE BUTTON, "Open", on every row — the "Waiting on others" rule: there is
// nothing to do from a list, only a doorway to the document at the marker.

import type { JSX } from "react";
import { isGuestPrincipalId } from "@draftmesh/contracts";
import type { UpdateItem } from "../inbox/inbox-partition";
import {
  subjectRecord,
  updateActor,
  updateLine,
  updateQuestionLine,
  updateTitle,
  updateTitleFrame,
} from "../inbox/inbox-item-view";
import { absoluteTimeTitle, formatRelativeTime } from "./relative-time";
import { ROW, WAITING_ACTION_BUTTON } from "./waiting-section";

/**
 * Is the person an Updates row names an external guest? Asked of the same
 * record `updateActor` names (`subjectRecord`), so the meta line can never say
 * "external guest" about somebody the row does not name. An approval-outdated
 * row names nobody.
 */
export function isGuestUpdate(item: UpdateItem): boolean {
  if (item.kind === "approval-outdated" || item.kind === "comment-context-changed") return false;
  const record = subjectRecord({
    marker: item.marker,
    ...(item.subjectReplyIndex === undefined ? {} : { subjectReplyIndex: item.subjectReplyIndex }),
  });
  return isGuestPrincipalId(record.principalId);
}

/** The second line: the path, plus "external guest" when it applies. */
export function updateMetaLine(item: UpdateItem): string {
  return isGuestUpdate(item) ? `${item.docPath} · external guest` : item.docPath;
}

export function UpdatesSection(props: {
  /** From `partitionUpdates` — already ordered, newest first. */
  items: readonly UpdateItem[];
  titleFor: (docPath: string) => string;
  now: number;
  /** Open the document AT this row's marker. */
  onOpen: (item: UpdateItem) => void;
  /** Phone-only wrapping and touch sizing; desktop keeps its compact rows. */
  presentation?: "desktop" | "phone";
}): JSX.Element | null {
  if (props.items.length === 0) return null;
  const phone = props.presentation === "phone";
  return (
    <section
      aria-label="Updates"
      data-dm-updates-section
      data-dm-updates-presentation={phone ? "phone" : "desktop"}
      className={phone ? "mt-6 px-4" : "mt-6"}
    >
      <h3 className="dm-section-label mb-1.5">{`Updates · ${props.items.length}`}</h3>
      <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
        {props.items.map((item) => {
          const actor = updateActor(item);
          const age = formatRelativeTime(item.at, props.now);
          const line = updateLine(item, props.now);
          const title = updateTitle(item, props.titleFor);
          const frame = updateTitleFrame(item);
          const question = updateQuestionLine(item);
          return (
            <li
              key={item.id}
              data-dm-update-row={item.docPath}
              data-dm-update-kind={item.kind}
              className={phone ? `${ROW} flex-wrap` : ROW}
            >
              {/* No disc for a row that names nobody (approval-outdated, or an
                  unattributed record): the blank slot keeps the text column
                  aligned with its neighbours (#765). */}
              {actor === null || actor.subjectKind === "none" ? (
                <span aria-hidden="true" data-dm-update-no-actor="" className="h-6 w-6 shrink-0" />
              ) : (
                <span
                  aria-hidden="true"
                  data-dm-update-actor=""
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
                  {actor === null ? (
                    <>
                      <b className="font-semibold text-zinc-900">{title}</b>
                      {line === null ? null : <span>{`· ${line}`}</span>}
                    </>
                  ) : (
                    <>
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
                      <span>{frame.before}</span>
                      {frame.after === "" ? (
                        <b className="font-semibold text-zinc-900">{title}</b>
                      ) : (
                        <span>
                          <b className="font-semibold text-zinc-900">{title}</b>
                          {frame.after}
                        </span>
                      )}
                    </>
                  )}
                </span>
                {question !== null ? (
                  <span data-dm-question-line="" className={phone ? "mt-0.5 block whitespace-normal break-words text-[12px] leading-tight text-zinc-600" : "mt-0.5 block truncate text-[12px] leading-tight text-zinc-600"}>
                    {question}
                  </span>
                ) : null}
                <span className="mt-0.5 block truncate text-[12px] leading-tight text-zinc-500">
                  {updateMetaLine(item)}
                </span>
              </span>
              {age === "" ? null : (
                <span
                  title={absoluteTimeTitle(item.at)}
                  className="shrink-0 whitespace-nowrap text-[12px] text-zinc-500"
                >
                  {age}
                </span>
              )}
              <button
                type="button"
                onClick={() => props.onOpen(item)}
                data-dm-update-action={item.kind}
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
