// The workspace landing page's header (issue #257, D2 / D5).
//
// This header IS the per-workspace settings surface — the app has none today
// and the spec is explicit that it should not grow a second one. It carries,
// in order:
//
//   1. the workspace's name and its KIND BADGE, a menu of the choosable kinds
//      plus "Not chosen";
//   2. the line under the title and the landing's action row (both slots the
//      map view fills);
//   3. a failed mutation's message, verbatim;
//   4. the D2 adoption hint, shown only while the kind was never chosen and
//      the contents look like something.
//
// RETYPING IS THE OWNER'S (D5). On a row whose caller may not retype it the
// badge renders as a plain label — not a disabled menu. A control you were
// never entitled to is not applicable.

import { useEffect, useRef, useState, type JSX } from "react";
import type { WorkspaceKind, WorkspaceLooksLike, WorkspaceSummary } from "@draftmesh/contracts";
import {
  CHOOSABLE_WORKSPACE_KINDS,
  UNCHOSEN_KIND_LABEL,
  adoptChoiceLabel,
  adoptionHint,
  kindGlyph,
  kindWord,
} from "../workspaces/workspace-kind-view";

const MENU_ITEM =
  "flex w-full items-center gap-2 px-3 py-1.5 text-left text-[13px] text-zinc-700 hover:bg-zinc-100 focus:bg-zinc-100 focus:outline-none";

/**
 * What the retype control says while no kind has been chosen (#406 Phase 2).
 *
 * NOT `UNCHOSEN_KIND_LABEL`. "Not chosen" is a STATE word and it reads, on the
 * one heading line of a landing page, as a fact about the workspace worth
 * knowing — which it is not: most workspaces never need a kind, and the spec's
 * relevance matrix is explicit that the kind word renders "only when a kind is
 * chosen". This is an INVITATION, shown only to the people who may act on it,
 * and it replaces the badge rather than joining it. `workspace-kind-view`'s
 * label stays exactly as it is: the picker and the phone switcher print it in
 * a list of workspaces, where "Not chosen" is the honest column value.
 */
export const CHOOSE_KIND_LABEL = "Choose a kind…";

function KindBadge(props: {
  kind: WorkspaceKind | null;
  canRetype: boolean;
  busy: boolean;
  onSetKind: (kind: WorkspaceKind | null) => void;
}): JSX.Element | null {
  const [open, setOpen] = useState(false);
  const boxRef = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    if (!open) return;
    function onDown(e: MouseEvent): void {
      if (boxRef.current !== null && !boxRef.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  const face = (
    <>
      <span aria-hidden="true">{kindGlyph(props.kind)}</span>
      <span>{props.kind === null ? CHOOSE_KIND_LABEL : kindWord(props.kind)}</span>
    </>
  );

  // #406 Phase 2: no kind and no right to choose one ⇒ nothing at all. A
  // shared-in row's reader gains nothing from being told the owner has not
  // classified the workspace, and the chip is the widest thing on the line.
  if (props.kind === null && !props.canRetype) return null;

  if (!props.canRetype) {
    return (
      <span
        data-dm-workspace-kind={props.kind ?? "none"}
        className="inline-flex items-center gap-1.5 rounded-full border border-zinc-300 bg-zinc-50 px-2.5 py-1 text-[12px] font-medium text-zinc-700"
      >
        {face}
      </span>
    );
  }

  return (
    <span ref={boxRef} className="relative inline-flex">
      <button
        type="button"
        data-dm-workspace-kind={props.kind ?? "none"}
        aria-expanded={open}
        aria-haspopup="menu"
        disabled={props.busy}
        onClick={() => setOpen((v) => !v)}
        className="inline-flex items-center gap-1.5 rounded-full border border-zinc-300 bg-white px-2.5 py-1 text-[12px] font-medium text-zinc-700 hover:border-zinc-400 hover:bg-zinc-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:opacity-60"
      >
        {face}
        <span aria-hidden="true" className="text-zinc-400">
          ▾
        </span>
      </button>
      {open ? (
        <div
          role="menu"
          aria-label="Workspace kind"
          className="absolute left-0 top-full z-20 mt-1 min-w-[190px] rounded-lg border border-zinc-200 bg-white py-1 shadow-lg"
        >
          {CHOOSABLE_WORKSPACE_KINDS.map((kind) => (
            <button
              key={kind}
              type="button"
              role="menuitem"
              className={MENU_ITEM}
              onClick={() => {
                setOpen(false);
                props.onSetKind(kind);
              }}
            >
              <span aria-hidden="true">{kindGlyph(kind)}</span>
              <span>{kindWord(kind)}</span>
              {props.kind === kind ? <span className="ml-auto text-zinc-400">✓</span> : null}
            </button>
          ))}
          <div className="my-1 border-t border-zinc-200" />
          <button
            type="button"
            role="menuitem"
            className={MENU_ITEM}
            onClick={() => {
              setOpen(false);
              props.onSetKind(null);
            }}
          >
            <span aria-hidden="true">{kindGlyph(null)}</span>
            <span>{UNCHOSEN_KIND_LABEL}</span>
            {props.kind === null ? <span className="ml-auto text-zinc-400">✓</span> : null}
          </button>
        </div>
      ) : null}
    </span>
  );
}

export interface WorkspaceLandingHeaderProps {
  ws: string;
  /** The workspace's display name — the page's title. */
  workspaceName: string;
  /** This workspace's row, when the shell holds one. */
  summary?: WorkspaceSummary | undefined;
  /** The kind: the row's, else the map root's facts. `null` is never chosen. */
  kind: WorkspaceKind | null;
  looksLike?: WorkspaceLooksLike | undefined;
  /** Owner-only controls (D5): false where the caller may not retype. */
  canRetype: boolean;
  /** Anything to the right of the badge — the document count, sync state. */
  trailing?: JSX.Element | null;
  /**
   * #406 Phase 2: the line under the title — "353 documents · synced 2 minutes
   * ago". A slot rather than fields, because every clause in it is the map
   * view's fact (the count it already holds, the row's `lastSyncedAt`, whether
   * a refresh is in flight) and this header has no business re-deriving them.
   */
  sub?: JSX.Element | string | null;
  /**
   * #406 Phase 2: the landing's action row ("New document", "Knowledge",
   * "Workspace map", export). A slot for the same reason as `sub` — each
   * action is the shell's wire, not this header's. Null renders no row.
   */
  actions?: JSX.Element | null;
  onSetKind?: (kind: WorkspaceKind | null) => void | Promise<void>;
  /** A failed mutation's message, rendered verbatim under the header. */
  error?: string | null;
  busy?: boolean;
}

export function WorkspaceLandingHeader(props: WorkspaceLandingHeaderProps): JSX.Element {
  const hint = adoptionHint(props.looksLike, props.kind);
  const busy = props.busy === true;

  return (
    <header data-dm-workspace-landing-header className="mb-5 border-b border-zinc-200 pb-4">
      <div className="flex flex-wrap items-center gap-2">
        {/* H1: on the landing this IS the page, and the only other h1 in the
            shell is the brand lockup whose accessible name is "DraftMesh". */}
        <h1 className="text-2xl font-semibold tracking-tight text-zinc-900">
          {props.workspaceName}
        </h1>
        <KindBadge
          kind={props.kind}
          canRetype={props.canRetype && props.onSetKind !== undefined}
          busy={busy}
          onSetKind={(kind) => void props.onSetKind?.(kind)}
        />
        {props.trailing}
      </div>

      {props.sub === null || props.sub === undefined || props.sub === "" ? null : (
        <p data-dm-landing-sub className="mt-1 text-[13px] text-zinc-500">
          {props.sub}
        </p>
      )}

      {props.actions != null ? (
        <div data-dm-landing-actions className="mt-3 flex flex-wrap items-center gap-2">
          {props.actions}
        </div>
      ) : null}

      {props.error != null && props.error !== "" ? (
        <p role="alert" data-dm-landing-error className="mt-2 text-[13px] text-red-700">
          {props.error}
        </p>
      ) : null}

      {hint !== null && props.canRetype && props.onSetKind !== undefined ? (
        <div
          data-dm-kind-hint={props.looksLike}
          className="mt-3 rounded-lg border border-accent-200 bg-accent-50 px-3 py-2.5"
        >
          <p className="text-[13px] text-zinc-800">
            {props.looksLike === "skill"
              ? "This folder looks like a skill (SKILL.md at the root, with a name and a description)."
              : "This folder looks like a page (index.html at the root)."}
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            {hint.choices.map((choice) => (
              <button
                key={choice}
                type="button"
                disabled={busy}
                onClick={() => void props.onSetKind?.(choice)}
                className="rounded border border-zinc-300 bg-white px-2 py-1 text-[12px] font-medium text-zinc-700 hover:bg-zinc-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:opacity-60"
              >
                {adoptChoiceLabel(choice)}
              </button>
            ))}
            <span className="text-[11px] text-zinc-500">
              Detection suggests; a person decides. No file is written either way.
            </span>
          </div>
        </div>
      ) : null}
    </header>
  );
}
