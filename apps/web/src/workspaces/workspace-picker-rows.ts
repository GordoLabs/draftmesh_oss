// The picker's render list: filtering by kind, and nesting a child one level
// under each parent it is part of (issue #257, D4).
//
// Pure and list-shaped on purpose. The list this returns is what the picker
// renders AND what its roving tabindex walks, so visual order and keyboard
// order can never drift — and a child with two parents, which renders TWICE,
// cannot collide with itself in a ref map keyed by workspace id alone (hence
// `key`, which folds the parent in).
//
// Rules, each of them a test in workspace-picker-rows.test.ts:
// - Nesting happens under the `all` filter only. A kind filter is a flat
//   answer to "show me the skills"; nesting a matching child under a
//   non-matching parent would put a row on screen the filter excluded.
// - An ORPHAN — a child whose parent is not in the visible list (the caller
//   cannot see it, or a filter removed it) — renders at top level rather than
//   vanishing. A link is never allowed to hide a workspace from its owner.
// - A nested child does NOT also appear as a root row.
// - Edges are read from BOTH ends: a `direction: "child"` link on the parent
//   and a `direction: "parent"` link on the child describe the same edge, and
//   either alone is enough to nest.

import type { WorkspaceKind, WorkspaceSummary } from "@draftmesh/contracts";
import { matchesKindFilter, type KindFilter } from "./workspace-kind-view";

export interface PickerRow {
  summary: WorkspaceSummary;
  /** The parent this row is rendered under, or null for a top-level row. */
  parentWs: string | null;
  /** Stable React key / ref key. A child under two parents yields two rows. */
  key: string;
}

/** `child → parents`, from every link on every visible row, both directions. */
function collectEdges(workspaces: readonly WorkspaceSummary[]): Map<string, string[]> {
  const parentsOf = new Map<string, Set<string>>();
  const add = (child: string, parent: string): void => {
    if (child === parent) return;
    const existing = parentsOf.get(child);
    if (existing === undefined) parentsOf.set(child, new Set([parent]));
    else existing.add(parent);
  };
  for (const summary of workspaces) {
    for (const link of summary.links ?? []) {
      // #330 display-only cloud relations must not create local topology,
      // even when a foreign cloud id happens to equal another local id.
      if (link.relation !== "part_of" || link.readOnly === true) continue;
      if (link.direction === "parent") add(summary.ws, link.ws);
      else add(link.ws, summary.ws);
    }
  }
  const out = new Map<string, string[]>();
  for (const [child, parents] of parentsOf) out.set(child, [...parents]);
  return out;
}

export function pickerRowKey(ws: string, parentWs: string | null): string {
  return `${parentWs ?? "root"}:${ws}`;
}

/**
 * Build the picker's flat render list for `filter`, in list order, with
 * children immediately following the parent they are nested under.
 */
export function buildPickerRows(
  workspaces: readonly WorkspaceSummary[],
  filter: KindFilter
): PickerRow[] {
  const visible = workspaces.filter((w) => matchesKindFilter(filter, w.kind));
  if (filter !== "all") {
    return visible.map((summary) => ({ summary, parentWs: null, key: pickerRowKey(summary.ws, null) }));
  }

  const parentsOf = collectEdges(visible);
  const byId = new Map(visible.map((w) => [w.ws, w] as const));
  /** Parents that are actually on screen — an orphan's link is ignored. */
  const visibleParentsOf = (ws: string): string[] =>
    (parentsOf.get(ws) ?? []).filter((parent) => byId.has(parent));

  const isTopLevel = (ws: string): boolean => visibleParentsOf(ws).length === 0;

  const rows: PickerRow[] = [];
  const nested = new Set<string>();
  for (const summary of visible) {
    if (!isTopLevel(summary.ws)) continue;
    rows.push({ summary, parentWs: null, key: pickerRowKey(summary.ws, null) });
    for (const child of visible) {
      if (!visibleParentsOf(child.ws).includes(summary.ws)) continue;
      rows.push({ summary: child, parentWs: summary.ws, key: pickerRowKey(child.ws, summary.ws) });
      nested.add(child.ws);
    }
  }
  // Nesting is ONE level (D4). A workspace whose only parents are themselves
  // nested would otherwise be drawn nowhere — it comes back at top level
  // rather than disappearing from its owner's own picker.
  for (const summary of visible) {
    if (isTopLevel(summary.ws) || nested.has(summary.ws)) continue;
    rows.push({ summary, parentWs: null, key: pickerRowKey(summary.ws, null) });
  }
  return rows;
}

/** Every visible row's kind, for the chip counts. */
export function kindsOf(workspaces: readonly WorkspaceSummary[]): (WorkspaceKind | null)[] {
  return workspaces.map((w) => w.kind);
}
