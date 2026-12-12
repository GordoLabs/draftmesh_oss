// The header's notifications menu (issue #939, specs/notifications-menu-design.md).
//
// A bell beside Home that carries the "waiting on you" count and, pressed,
// lists those items — so the answer to "what is waiting?" is one click from
// inside a document instead of a trip to the landing.
//
// ---------------------------------------------------------------------------
// A LIST OF DOORS, NOT A PLACE TO DECIDE.
//
// Each row is one button that opens the document AT the marker, exactly as the
// landing's "Waiting on you" rows do (see waiting-section.tsx's header for why
// none of these acts can be done honestly from a list).
//
// INVARIANT 1 — TWO LISTS, EACH NUMBER COUNTS ITS OWN (#1167 D7). The popover
// holds two separately headed groups, and every number it prints is the length
// of the list it heads:
//   - "Waiting on you": rows, order and the badge's number (and the bell's
//     accessible name) all come from `waitingItems`, the one rule the landing
//     and the badge already share — this menu adds no second definition.
//   - "Updates · K": the shell's `partitionUpdates` list, computed once beside
//     the inbox; K is that list's full length, the rows its first
//     UPDATES_CAP. Updates never reach the badge: they ask nothing of anyone.
//
// #1203 U4: the rows come from the shell's ONE `waitingRows` computation, so
// the badge, the bell and the landing section count the same rows.
//
// PRESENT AT ZERO. The landing section disappears at zero because a page should
// not carry an empty panel; a control is different — one that comes and goes
// cannot be learned. So the bell always renders (its badge does not), and the
// popover the user opened answers the question they asked: "Nothing is waiting
// on you."
// ---------------------------------------------------------------------------

import { useEffect, useRef, useState, type JSX, type KeyboardEvent } from "react";
import type { InboxItem, UpdateItem } from "../inbox/inbox-partition";
import {
  itemAct,
  itemActor,
  itemAtRiskLine,
  updateActor,
  updateLine,
  updateQuestionLine,
  updateTitle,
  updateTitleFrame,
  questionFirstLine,
} from "../inbox/inbox-item-view";
import { formatRelativeTime, relativeTimeTitle } from "./relative-time";
import {
  DueChip,
  waitingAction,
  waitingItems,
  waitingMetaLine,
  type WaitingRow,
} from "./waiting-section";
import { updateMetaLine } from "./updates-section";

/** Rows the popover lists before handing the rest to Home. */
export const NOTIFICATIONS_CAP = 8;

/** Updates rows the popover lists under the waiting ones (#1167 D7). */
export const UPDATES_CAP = 5;

/** Where the open workspace's sweep is, as far as this menu cares. */
export type NotificationsStatus = "loading" | "loaded" | "failed";

/** The bell's accessible name — the badge itself is aria-hidden. */
export function notificationsLabel(count: number): string {
  return count > 0 ? `Notifications, ${count} waiting` : "Notifications";
}

const ICON_BUTTON =
  "relative flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-zinc-200 bg-zinc-50 text-zinc-600 hover:border-zinc-300 hover:bg-zinc-100 hover:text-zinc-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 aria-expanded:border-zinc-300 aria-expanded:bg-zinc-100 aria-expanded:text-zinc-900";

const FOOTER_BUTTON =
  "w-full rounded-md px-2.5 py-1.5 text-left text-[13px] font-medium text-zinc-700 hover:bg-zinc-100 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400";

/** Every row's frame — the waiting rows and the Updates rows alike. */
const ROW_BUTTON =
  "flex w-full items-start gap-2.5 rounded-lg px-2 py-2 text-left hover:bg-zinc-50 focus:outline-none focus-visible:bg-zinc-50 focus-visible:ring-2 focus-visible:ring-zinc-400";

export function NotificationsMenu(props: {
  /** The open workspace's PARTITIONED inbox; filtered by `waitingItems` here. */
  items: readonly InboxItem[];
  /**
   * #1203 U4: the shell's `waitingRows`. When given, these ARE the rows and
   * the badge; absent, `waitingItems(items)`.
   */
  rows?: readonly WaitingRow[];
  status: NotificationsStatus;
  /**
   * The open workspace. The popover closes when it changes: it is anchored to
   * a count that has just changed what it means.
   */
  ws: string;
  /** The document's title, or its basename — never empty. */
  titleFor: (docPath: string) => string;
  /**
   * #1167: the open workspace's Updates (`partitionUpdates`), listed under
   * the waiting rows in their own group. Never counted by the badge.
   */
  updates?: readonly UpdateItem[];
  /**
   * Open the document AT this item's marker — a waiting row or an update.
   */
  onOpenItem: (item: Pick<InboxItem, "docPath"> & Partial<Pick<InboxItem, "marker">>) => void;
  onGoHome: () => void;
  /** Re-run a failed sweep. */
  onRetry: () => void;
  /** Told on every open and close — the shell refreshes the sweep on open. */
  onOpenChange?: (open: boolean) => void;
  /** Test seam: the clock relative times are measured from. */
  now?: number;
}): JSX.Element {
  const { onOpenChange } = props;
  const [open, setOpen] = useState(false);
  // Taken when the popover opens, so every row ages from the same instant.
  const [openedAt, setOpenedAt] = useState(0);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const bellRef = useRef<HTMLButtonElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);

  const rows = props.rows ?? waitingItems(props.items);
  const count = rows.length;
  const shown = rows.slice(0, NOTIFICATIONS_CAP);
  const updates = props.updates ?? [];
  const shownUpdates = updates.slice(0, UPDATES_CAP);
  const now = props.now ?? openedAt;

  function setOpenAndTell(next: boolean): void {
    setOpen(next);
    if (next) setOpenedAt(Date.now());
    onOpenChange?.(next);
  }

  useEffect(() => {
    setOpen(false);
  }, [props.ws]);

  // Outside-press dismissal, `mousedown` so the popover is gone before the
  // press lands on whatever was behind it — the shell's usual recipe.
  useEffect(() => {
    if (!open) return;
    function onDown(e: MouseEvent): void {
      if (wrapRef.current?.contains(e.target as Node) === true) return;
      setOpen(false);
      onOpenChange?.(false);
    }
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open, onOpenChange]);

  // Escape with focus outside the popover — on <body>, or on the bell itself
  // (Shift+Tab out of the panel). A press inside the panel is the dialog's
  // own handler's. One press closes one thing, so a press on the bell stops
  // here rather than also reaching the shell's own Escape handlers.
  useEffect(() => {
    if (!open) return;
    function onKey(e: globalThis.KeyboardEvent): void {
      if (e.key !== "Escape") return;
      if (dialogRef.current?.contains(e.target as Node) === true) return;
      if (bellRef.current?.contains(e.target as Node) === true) e.stopPropagation();
      setOpen(false);
      onOpenChange?.(false);
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open, onOpenChange]);

  // Focus into the popover on open and back to the BELL on close — not to
  // whatever was focused at open, which after a mouse click is <body> in
  // Safari and Firefox on macOS (a clicked button takes no focus there).
  // Only when focus is still ours to give: a press outside that focused
  // something else keeps it.
  useEffect(() => {
    if (!open) return;
    dialogRef.current?.focus();
    return () => {
      const active = document.activeElement;
      const ours =
        active === null ||
        active === document.body ||
        wrapRef.current?.contains(active) === true;
      if (ours && bellRef.current?.isConnected === true) bellRef.current.focus();
    };
  }, [open]);

  function onDialogKeyDown(e: KeyboardEvent<HTMLDivElement>): void {
    if (e.key === "Escape") {
      // One press closes one thing: the shell binds Escape for its own
      // dismissals too.
      e.stopPropagation();
      setOpenAndTell(false);
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const buttons = Array.from(
      dialogRef.current?.querySelectorAll<HTMLButtonElement>("button[data-dm-menu-row]") ?? []
    );
    if (buttons.length === 0) return;
    e.preventDefault();
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      e.key === "ArrowDown"
        ? at < 0 ? 0 : (at + 1) % buttons.length
        : at < 0 ? buttons.length - 1 : (at - 1 + buttons.length) % buttons.length;
    buttons[next]?.focus();
  }

  return (
    <div ref={wrapRef} className="relative shrink-0">
      <button
        ref={bellRef}
        type="button"
        data-testid="header-notifications-trigger"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={notificationsLabel(count)}
        title="Notifications"
        onClick={() => setOpenAndTell(!open)}
        className={ICON_BUTTON}
      >
        <svg
          aria-hidden="true"
          viewBox="0 0 16 16"
          className="h-4 w-4 shrink-0"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
        >
          <path
            d="M4 6.5a4 4 0 0 1 8 0v2.7l1.2 2.3H2.8L4 9.2z"
            strokeLinejoin="round"
          />
          <path d="M6.5 13.2a1.6 1.6 0 0 0 3 0" strokeLinecap="round" />
        </svg>
        {count > 0 ? (
          <span
            aria-hidden="true"
            data-testid="header-notifications-badge"
            className="absolute -right-1.5 -top-1.5 flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-blue-600 px-1 text-[11px] font-bold tabular-nums text-white"
          >
            {count}
          </span>
        ) : null}
      </button>
      {open ? (
        <div
          ref={dialogRef}
          role="dialog"
          aria-label="Notifications"
          tabIndex={-1}
          onKeyDown={onDialogKeyDown}
          className="fixed inset-x-3 top-16 z-50 mt-2 overflow-hidden rounded-2xl border border-zinc-200 bg-white text-left shadow-[0_12px_32px_rgba(23,38,50,.2)] focus:outline-none sm:inset-x-auto sm:right-3 sm:w-[360px] lg:absolute lg:right-auto lg:left-0 lg:top-full"
        >
          <h2 className="m-0 px-4 pb-2 pt-3.5 text-[13px] font-semibold text-zinc-900">
            {count > 0 ? `Waiting on you · ${count}` : "Waiting on you"}
          </h2>
          <div className="max-h-[min(28rem,calc(100vh-14rem))] overflow-y-auto px-2">
            {props.status === "loaded" || count > 0 ? (
              count > 0 ? (
                <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
                  {shown.map((item) => (
                    <li key={item.id}>
                      <NotificationRow
                        item={item}
                        title={props.titleFor(item.docPath)}
                        now={now}
                        onOpen={() => {
                          setOpenAndTell(false);
                          props.onOpenItem(item);
                        }}
                      />
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="m-0 px-2 pb-3 text-[13px] text-zinc-500">Nothing is waiting on you.</p>
              )
            ) : props.status === "failed" ? (
              <div className="px-2 pb-3">
                <p className="m-0 text-[13px] text-zinc-600">Couldn&rsquo;t check what&rsquo;s waiting.</p>
                <button
                  type="button"
                  data-dm-menu-row=""
                  onClick={props.onRetry}
                  className="mt-2 h-7 rounded-md border border-zinc-300 bg-white px-2.5 text-[12px] font-medium text-zinc-700 hover:border-zinc-400 hover:bg-zinc-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
                >
                  Try again
                </button>
              </div>
            ) : (
              <p role="status" className="m-0 px-2 pb-3 text-[13px] text-zinc-500">
                Checking…
              </p>
            )}
            {updates.length > 0 ? (
              <section aria-label="Updates" data-dm-notifications-updates="" className="pb-2">
                <h3 className="m-0 px-2 pb-1 pt-2 text-[12px] font-semibold text-zinc-700">
                  {`Updates · ${updates.length}`}
                </h3>
                <ul className="m-0 flex list-none flex-col gap-0.5 p-0">
                  {shownUpdates.map((item) => (
                    <li key={item.id}>
                      <UpdateRow
                        item={item}
                        title={updateTitle(item, props.titleFor)}
                        now={now}
                        onOpen={() => {
                          setOpenAndTell(false);
                          props.onOpenItem({ docPath: item.docPath, marker: item.marker });
                        }}
                      />
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
          </div>
          <div className="mt-1 border-t border-zinc-100 p-2">
            <button
              type="button"
              data-dm-menu-row=""
              data-testid="notifications-go-home"
              onClick={() => {
                setOpenAndTell(false);
                props.onGoHome();
              }}
              className={FOOTER_BUTTON}
            >
              {count > NOTIFICATIONS_CAP ? `See all ${count} on Home` : "Go to Home"}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function NotificationRow(props: {
  item: InboxItem;
  title: string;
  now: number;
  onOpen: () => void;
}): JSX.Element {
  const { item, now } = props;
  const actor = itemActor(item);
  const action = waitingAction(item.lane, null, item.answerable);
  const age = formatRelativeTime(item.at, now);
  const atRisk = itemAtRiskLine(item, now);
  return (
    <button
      type="button"
      data-dm-menu-row=""
      data-dm-notification-row={item.docPath}
      data-dm-marker-ref={item.marker.id}
      data-dm-waiting-action={item.lane}
      onClick={props.onOpen}
      className={ROW_BUTTON}
    >
      {/* #765: an unattributed row draws no disc; the blank slot keeps the
          text column aligned. */}
      {actor.subjectKind === "none" ? (
        <span aria-hidden="true" className="mt-0.5 h-6 w-6 shrink-0" />
      ) : (
        <span
          aria-hidden="true"
          className={
            "mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold " +
            (actor.isAgent ? "bg-violet-100 text-violet-700" : "bg-zinc-200 text-zinc-600")
          }
        >
          {actor.initials}
        </span>
      )}
      <span className="min-w-0 flex-1">
        <span className="block text-[13px] leading-snug text-zinc-700">
          {actor.subjectKind === "none" ? (
            <span data-dm-unattributed="" className="text-zinc-500">
              {actor.label}
            </span>
          ) : (
            <b className="font-semibold text-zinc-900">{actor.label}</b>
          )}
          {actor.isAgent ? (
            <span className="ml-1 inline-flex items-center rounded border border-violet-200 bg-violet-100 px-1 align-[1px] text-[9px] font-semibold leading-4 text-violet-700">
              AI
            </span>
          ) : null}
          {` ${itemAct(item)} on `}
          <b className="font-semibold text-zinc-900">{props.title}</b>
        </span>
        {questionFirstLine(item.marker) !== null ? (
          <span data-dm-question-line="" className="mt-0.5 block truncate text-[12px] leading-tight text-zinc-600">
            {questionFirstLine(item.marker)}
          </span>
        ) : null}
        <span className="mt-0.5 block truncate text-[12px] leading-tight text-zinc-500">
          {waitingMetaLine(item)}
        </span>
        {atRisk !== null ? (
          <span className="mt-0.5 block truncate text-[12px] leading-tight text-zinc-500">
            {atRisk}
          </span>
        ) : null}
        <span className="mt-1 flex items-center gap-2 text-[12px]">
          <span className="font-medium text-blue-700">{action.label}</span>
          <DueChip dueDate={item.dueDate} now={now} />
          {age === "" ? null : (
            <span title={relativeTimeTitle(item.at, now)} className="text-zinc-500">
              {age}
            </span>
          )}
        </span>
      </span>
    </button>
  );
}

/** One Updates row — the waiting row's shape, with "Open" for its verb. */
function UpdateRow(props: {
  item: UpdateItem;
  title: string;
  now: number;
  onOpen: () => void;
}): JSX.Element {
  const { item, now } = props;
  const actor = updateActor(item);
  const line = updateLine(item, now);
  const age = formatRelativeTime(item.at, now);
  const frame = updateTitleFrame(item);
  const question = updateQuestionLine(item);
  return (
    <button
      type="button"
      data-dm-menu-row=""
      data-dm-notification-update-row={item.docPath}
      data-dm-update-kind={item.kind}
      data-dm-marker-ref={item.marker.id}
      onClick={props.onOpen}
      className={ROW_BUTTON}
    >
      {actor === null || actor.subjectKind === "none" ? (
        <span aria-hidden="true" className="mt-0.5 h-6 w-6 shrink-0" />
      ) : (
        <span
          aria-hidden="true"
          className={
            "mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold " +
            (actor.isAgent ? "bg-violet-100 text-violet-700" : "bg-zinc-200 text-zinc-600")
          }
        >
          {actor.initials}
        </span>
      )}
      <span className="min-w-0 flex-1">
        <span className="block text-[13px] leading-snug text-zinc-700">
          {actor === null ? (
            <>
              <b className="font-semibold text-zinc-900">{props.title}</b>
              {line === null ? null : ` · ${line}`}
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
                <span className="ml-1 inline-flex items-center rounded border border-violet-200 bg-violet-100 px-1 align-[1px] text-[9px] font-semibold leading-4 text-violet-700">
                  AI
                </span>
              ) : null}
              {` ${frame.before} `}
              <b className="font-semibold text-zinc-900">{props.title}</b>
              {frame.after}
            </>
          )}
        </span>
        {question !== null ? (
          <span data-dm-question-line="" className="mt-0.5 block truncate text-[12px] leading-tight text-zinc-600">
            {question}
          </span>
        ) : null}
        <span className="mt-0.5 block truncate text-[12px] leading-tight text-zinc-500">
          {updateMetaLine(item)}
        </span>
        <span className="mt-1 flex items-center gap-2 text-[12px]">
          <span className="font-medium text-blue-700">Open</span>
          {age === "" ? null : (
            <span title={relativeTimeTitle(item.at, now)} className="text-zinc-500">
              {age}
            </span>
          )}
        </span>
      </span>
    </button>
  );
}
