// "Recently edited" — the desktop landing's second section (epic #406, Phase 2).
//
// The landing used to print EVERY document in the workspace at the root, each
// with its byte size, its section count and an editable summary. On a
// 353-document workspace that is not a landing page, it is a database dump:
// the thing a person actually came for — the five documents they were just in
// — was below the fold, and the one fact they wanted about each (is anything
// waiting on it?) was not shown at all.
//
// So the root lists every document but PREVIEWS only the first rows — five
// on the dated ("Recently edited") basis, ten on the A–Z basis — with a
// **Show N more** button for the rest (#1190: a capped A–Z list silently hid
// every document past the fifth on cloud, where nothing is dated). Each row
// carries the two facts that decide whether to open it: how long ago it
// changed, and what is outstanding on it. The drill-in views are untouched.
//
// ---------------------------------------------------------------------------
// THE HEADING IS NOT A CONSTANT.
//
// `inbox/docs-listing.ts` picks the recents basis and `recentsHeading` names
// it, and both are reused here rather than restated: "Recently edited" is a
// claim about time that is only true when EVERY row carries a `modifiedAt`,
// which is a property of the HOST (the local daemon stats each file; the
// cloud backend store omits the field). A desktop landing that hard-coded the
// heading would print "Recently edited" over an alphabetical list on cloud —
// the exact fabrication the mobile rule exists to prevent.
// ---------------------------------------------------------------------------

import { useState, type JSX } from "react";
import type { DocListItem } from "@draftmesh/contracts";
import { recentDocs, recentsHeading, type RecentsBasis } from "../inbox/docs-listing";
import { docDisplayTitle } from "../workspaces/doc-display-title";
import { docStateLine, type DocActivity } from "../workspaces/doc-activity";
import { DocIcon } from "./icons";

/**
 * The rows shown on the dated ("Recently edited") basis before **Show N more**.
 * Five is the board's count: enough to recognize the week, short enough to scan.
 */
export const RECENT_DOCS_LIMIT = 5;

/**
 * The rows shown on the A–Z basis before **Show N more** (#1190). Ten fits above
 * the fold, and a workspace of nine documents or fewer shows whole with no
 * button at all; an alphabetical list has no "most relevant first", so its
 * preview is longer than the dated one.
 */
export const AZ_PREVIEW_ROWS = 10;

/**
 * The folder a document sits in, with its trailing slash — "plans/", or "" at
 * the workspace root.
 *
 * NOT `docKicker`: that renders "plans /" with a space, which is right above a
 * document title and wrong inside a one-line meta string. The row's title
 * already carries the file's own name, so repeating the basename here would
 * spend the line on something the eye has just read.
 */
export function folderPrefix(path: string): string {
  const cut = path.lastIndexOf("/");
  return cut === -1 ? "" : path.slice(0, cut + 1);
}

/**
 * The second line: where it is, then what is true of it.
 *
 * Each clause is independently omittable and the separator only ever appears
 * BETWEEN two present clauses — a root document on a host that sends no
 * `modifiedAt` and has nothing waiting renders no line at all rather than a
 * lone " · ".
 *
 * Exported so the rule is assertable without a DOM.
 */
export function recentDocLine(
  doc: DocListItem,
  activity: DocActivity | undefined,
  now: number
): string {
  const parts: string[] = [];
  const folder = folderPrefix(doc.path);
  if (folder !== "") parts.push(folder);
  const state = docStateLine(activity, doc.modifiedAt, now);
  if (state !== "") parts.push(state);
  return parts.join(" · ");
}

const ROW =
  "flex w-full items-center gap-3 border-b border-zinc-200 px-3 py-2 text-left last:border-b-0 hover:bg-zinc-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400";

/** The heading over the A–Z list once the documents in "Waiting on you" are left out of it (#766). */
export const OTHER_DOCS_HEADING = "Other documents, A–Z";

/**
 * The rows and heading the landing's second section shows (#766).
 *
 * Without `shownAbove` this is exactly the phone rule (`recentDocs` +
 * `recentsHeading`). With it — the desktop landing, where "Waiting on you"
 * already lists those documents — the documents the Waiting section renders
 * are left out on EITHER basis, so the list is the whole list of documents
 * not already above (the component previews it) and no document is listed
 * twice:
 *
 *   - TIMESTAMPED ("modified") basis: still newest first under "Recently
 *     edited" — the local daemon dates every listing, so this is the common
 *     desktop case and the one where the duplicate was most visible;
 *   - A–Z ("waiting") basis: the waiting-first bump is also dropped, because a
 *     list headed "A–Z" must be A–Z — the documents that bump existed for are
 *     the ones now above it — and the heading becomes "Other documents, A–Z".
 *
 * When nothing was left out the heading is the plain phone heading; when
 * everything was, there are no rows and the section hides itself.
 *
 * Exported so the rule is assertable without a DOM.
 */
export function landingRecents(
  allDocs: readonly DocListItem[],
  waitingPaths: readonly string[],
  shownAbove: readonly string[] | undefined,
  activity: ReadonlyMap<string, DocActivity>
): { basis: RecentsBasis; docs: DocListItem[]; heading: string } {
  const plain = recentDocs(allDocs, waitingPaths, Number.POSITIVE_INFINITY);
  const above = new Set(shownAbove ?? []);
  if (above.size > 0) {
    const rest = allDocs.filter((doc) => !above.has(doc.path));
    if (rest.length < allDocs.length) {
      // A subset of an all-dated list is all-dated, so the basis is unchanged
      // (an empty `rest` yields no rows, and the section hides itself).
      const { docs } = recentDocs(rest, [], Number.POSITIVE_INFINITY);
      if (plain.basis === "modified") {
        return { basis: "modified", docs, heading: recentsHeading("modified", false) };
      }
      return { basis: "waiting", docs, heading: OTHER_DOCS_HEADING };
    }
  }
  const someWaiting = plain.docs.some((doc) => (activity.get(doc.path)?.needsMe ?? 0) > 0);
  return { basis: plain.basis, docs: plain.docs, heading: recentsHeading(plain.basis, someWaiting) };
}

export function RecentDocsSection(props: {
  /** The workspace's drained document list. */
  docs: readonly DocListItem[];
  /** The inbox's document paths, most urgent first — the "waiting" basis order. */
  waitingPaths: readonly string[];
  /**
   * #766: the documents the landing's "Waiting on you" section already lists
   * above this one. They are left out here (on either basis) rather than
   * listed twice. Absent ⇒ nothing is left out.
   */
  shownAbove?: readonly string[];
  /** Per-document activity from the one inbox sweep. */
  activity: ReadonlyMap<string, DocActivity>;
  /** The clock every relative time on this render is measured from. */
  now: number;
  /** The preview row count; overrides both defaults (`RECENT_DOCS_LIMIT` / `AZ_PREVIEW_ROWS`). */
  limit?: number;
  /** #1190: the docs list is still draining or revalidating — its length is not a total. */
  docsLoading?: boolean;
  onOpen: (path: string) => void;
}): JSX.Element | null {
  const { basis, docs, heading } = landingRecents(
    props.docs,
    props.waitingPaths,
    props.shownAbove,
    props.activity
  );
  // Hooks before the early return. The landing keys this component on the
  // workspace, so a switch starts collapsed again.
  const [expanded, setExpanded] = useState(false);
  const preview = props.limit ?? (basis === "modified" ? RECENT_DOCS_LIMIT : AZ_PREVIEW_ROWS);
  const collapsible = docs.length > preview;
  const shown = expanded || !collapsible ? docs : docs.slice(0, preview);
  // Nothing to list: the map view's own "No documents yet" success state is
  // already on the page, and a second empty heading would only repeat it. On
  // the landing this is also the "every document is already in Waiting on
  // you" case (#766) — nothing left to say that the section above has not.
  if (docs.length === 0) return null;

  return (
    <section aria-label={heading} data-dm-recent-docs className="mt-6">
      <h3 className="dm-section-label mb-1.5">{heading}</h3>
      <div className="overflow-hidden rounded-xl border border-zinc-200 bg-white">
        {shown.map((doc) => {
          const line = recentDocLine(doc, props.activity.get(doc.path), props.now);
          return (
            <button
              key={doc.path}
              type="button"
              data-dm-recent-doc={doc.path}
              title={doc.path}
              onClick={() => props.onOpen(doc.path)}
              className={ROW}
            >
              <DocIcon className="h-4 w-4 shrink-0 text-zinc-400" />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13.5px] font-semibold text-zinc-900">
                  {/* `title` is present only when the host already held a map
                      entry matching this file's bytes; absent means "not known
                      for certain", so the basename is the honest fallback. */}
                  {doc.title ?? docDisplayTitle(null, doc.path)}
                </span>
                {line === "" ? null : (
                  <span className="mt-0.5 block truncate text-[12px] text-zinc-500">{line}</span>
                )}
              </span>
              <svg
                aria-hidden="true"
                viewBox="0 0 16 16"
                className="h-3.5 w-3.5 shrink-0 text-zinc-400"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
              >
                <path d="M6 3.5 10.5 8 6 12.5" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
          );
        })}
      </div>
      {collapsible ? (
        <button
          type="button"
          data-dm-show-all-docs
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
          className="mt-1.5 rounded text-[12.5px] font-medium text-zinc-600 hover:text-zinc-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
        >
          {/* "N more", not "all N": this list leaves out what Waiting on you
              already shows, so its length is not the workspace's document
              count printed in the header above (#1190). */}
          {expanded
            ? "Show fewer"
            : props.docsLoading === true
              ? "Show more"
              : `Show ${docs.length - preview} more`}
        </button>
      ) : null}
    </section>
  );
}
