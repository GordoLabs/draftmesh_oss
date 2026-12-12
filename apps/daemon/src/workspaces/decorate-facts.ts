// #257 D1/D5 — put `kind` and `links` on the workspace rows the API serves.
//
// This runs AFTER the engine's `decorateWorkspaceList` (which adds the map's
// `docCount` / `entryDoc` / `agentGuides`) and is the single producer of the
// two link-shaped fields: every summary producer defaults `kind` to null, and
// exactly one seam — the host's `WorkspaceFactsStore` — decides what it really
// is. That keeps the local manifest and the cloud `workspace.kind` column from
// becoming two half-authorities over the same fact.
//
// THE LEAK RULE (D4) is what makes this a decoration over the LIST rather than
// a per-workspace query. A link is stored as a bare id; a target the caller
// cannot see must be omitted, never surfaced as an opaque id, because the id's
// mere presence would confirm that a workspace exists. `list` IS the caller's
// visible set — the local registry, or the cloud host's owner-∪-shared-in
// directory — so resolving against it is the rule, not an approximation of it.
//
// It is also why the "Contains" side is derived from the same list instead of
// from `WorkspaceFactsStore.children()`: a child the caller cannot see would be
// dropped from the rendering anyway, so asking the store for children the
// caller may not see buys a round trip per workspace and nothing else. The
// store's `children()` stays for callers that are not rendering a directory
// (the map's root block, per-workspace surfaces).

import type { WorkspaceKind, WorkspaceLink, WorkspaceSummary } from "@draftmesh/contracts";
import type { DocAccessContext } from "@draftmesh/engine/docs/doc-store";
import type { WorkspaceFactsStore } from "./facts-store.js";

// RENDER DEPTH (D4): exactly ONE hop each way. A row carries its immediate
// parents and its immediate children and stops — the picker nests one level
// and the map block shows one hop, so a grandparent is reached by following a
// link, never inlined. That cap is why nothing here is recursive.

/**
 * Basename of a workspace path, for `WorkspaceLink.name`. Splits on BOTH
 * separators: a manifest written on Windows can reach a POSIX daemon through a
 * synced account list, and `path.basename` on POSIX would return the whole
 * backslashed string as one segment.
 *
 * Mirrors `apps/web/src/workspaces/workspace-label.ts` — including its rule
 * that a label equal to the workspace id is NOT a name (the cloud seeds
 * `name = id` for legacy create-on-first-push rows). Rather than shipping
 * "01M0…" as a display name, the field is omitted and the client applies its
 * own "Unnamed workspace" label.
 *
 * KNOWN LIMITATION, shared with that helper: on the CLOUD host `path` is not a
 * path at all — it carries the ACCT-002 display name — so a workspace named
 * "Q3/Pricing" renders here as "Pricing". Deliberately mirrored rather than
 * fixed one-sidedly: a link's name must read the same as the same workspace's
 * own row in the picker, and the shared derivation is the web's to change.
 */
function linkNameFor(summary: Pick<WorkspaceSummary, "ws" | "path">): string | undefined {
  const trimmed = summary.path.replace(/[/\\]+$/, "");
  const cut = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  const base = cut === -1 ? trimmed : trimmed.slice(cut + 1);
  if (base === "" || base === summary.ws) return undefined;
  return base;
}

function makePartOfLink(
  target: Pick<WorkspaceSummary, "ws" | "path">,
  direction: "parent" | "child",
  kind: WorkspaceKind | null
): WorkspaceLink {
  const name = linkNameFor(target);
  return {
    ws: target.ws,
    relation: "part_of",
    direction,
    ...(name !== undefined ? { name } : {}),
    kind,
  };
}

function makeRelatedLink(
  target: Pick<WorkspaceSummary, "ws" | "path">,
  kind: WorkspaceKind | null
): WorkspaceLink {
  const name = linkNameFor(target);
  return {
    ws: target.ws,
    relation: "related",
    direction: "peer",
    ...(name !== undefined ? { name } : {}),
    kind,
  };
}

const LINK_DIRECTION_ORDER = { parent: 0, child: 1, peer: 2 } as const;

function compareLinks(left: WorkspaceLink, right: WorkspaceLink): number {
  const direction = LINK_DIRECTION_ORDER[left.direction] - LINK_DIRECTION_ORDER[right.direction];
  if (direction !== 0) return direction;
  const label = (left.name ?? left.ws).localeCompare(right.name ?? right.ws, undefined, {
    sensitivity: "base",
  });
  return label !== 0 ? label : left.ws.localeCompare(right.ws);
}

/**
 * Overlay `kind` and `links` onto every row of a workspace list.
 *
 * `list` must be the CALLER's complete visible set — passing a filtered slice
 * would silently drop real links rather than hide unauthorised ones.
 *
 * With no store the list is returned untouched (rows keep the `kind: null`
 * their producer set and carry no `links`), which is the honest answer for a
 * host that does not hold these facts: `links` absent means "this host does
 * not resolve links", while `[]` means "resolved, and there are none".
 *
 * A row whose producer ALREADY resolved its links is left alone. On the cloud
 * host `createCloudWorkspaceDirectory` resolves them itself, against the same
 * owned-∪-shared-in predicate, labelling each end with the workspace's DISPLAY
 * NAME and sorting parents-then-children-then-peers-by-name. Re-deriving those here would
 * relabel them through `linkNameFor`, whose basename rule is a path rule: a
 * cloud workspace named "Q3/Pricing" would come back as "Pricing" on
 * `GET /v1/workspaces` while the hosted-OAuth `list_workspaces` door — which
 * does not run this decoration — still said "Q3/Pricing". Two doors, one
 * caller, different bytes. One resolver per host, and the producer's wins.
 */
async function decorateOwnedWorkspaceFacts<T extends WorkspaceSummary>(
  list: T[],
  facts: WorkspaceFactsStore | undefined,
  _ctx: DocAccessContext
): Promise<T[]> {
  if (facts === undefined || list.length === 0) return list;
  // Nothing to do when every row arrived already resolved (the cloud host's
  // directory) — and no `getMany` round trip either, whose two selects would
  // have been thrown away.
  if (list.every((summary) => summary.links !== undefined)) return list;

  const ids = list.map((summary) => summary.ws);
  const visible = new Map<string, T>(list.map((summary) => [summary.ws, summary]));

  let held: Map<string, { kind: WorkspaceKind | null; partOf: string[]; related: string[] }>;
  try {
    held = await facts.getMany(ids);
  } catch {
    // A facts read must never take down a workspace listing: the rows are
    // still correct about paths, sync state and availability, and the client
    // renders an untyped, unlinked list rather than an error page.
    return list;
  }

  // The "Contains" side, built in one pass over the same visible set. A child
  // the caller cannot see is not in `list`, so it never enters this index —
  // which IS the leak rule, expressed structurally.
  const childrenOf = new Map<string, string[]>();
  for (const summary of list) {
    for (const parentWs of held.get(summary.ws)?.partOf ?? []) {
      if (!visible.has(parentWs)) continue;
      const bucket = childrenOf.get(parentWs);
      if (bucket === undefined) childrenOf.set(parentWs, [summary.ws]);
      else bucket.push(summary.ws);
    }
  }

  // `related` is an undirected edge. Treat either visible endpoint's record as
  // evidence for the pair so a one-sided manifest left by a manual/interrupted
  // edit still renders symmetrically. Unknown endpoints remain invisible.
  const relatedOf = new Map<string, Set<string>>();
  const addRelated = (left: string, right: string): void => {
    const bucket = relatedOf.get(left);
    if (bucket === undefined) relatedOf.set(left, new Set([right]));
    else bucket.add(right);
  };
  for (const summary of list) {
    for (const peerWs of held.get(summary.ws)?.related ?? []) {
      if (peerWs === summary.ws || !visible.has(peerWs)) continue;
      addRelated(summary.ws, peerWs);
      addRelated(peerWs, summary.ws);
    }
  }

  const kindOf = (ws: string): WorkspaceKind | null => held.get(ws)?.kind ?? null;

  return list.map((summary) => {
    // Producer-resolved: keep its array and its labels verbatim.
    if (summary.links !== undefined) return summary;
    const links: WorkspaceLink[] = [];

    for (const parentWs of held.get(summary.ws)?.partOf ?? []) {
      const parent = visible.get(parentWs);
      // Unknown to this caller — omitted entirely, never as a bare id.
      if (parent === undefined) continue;
      // A self-link cannot be created through the store, but a manifest edited
      // by hand can hold one; rendering it would show a workspace inside
      // itself in both directions.
      if (parentWs === summary.ws) continue;
      links.push(makePartOfLink(parent, "parent", kindOf(parentWs)));
    }

    for (const childWs of childrenOf.get(summary.ws) ?? []) {
      if (childWs === summary.ws) continue;
      const child = visible.get(childWs);
      if (child === undefined) continue;
      links.push(makePartOfLink(child, "child", kindOf(childWs)));
    }

    for (const peerWs of relatedOf.get(summary.ws) ?? []) {
      const peer = visible.get(peerWs);
      if (peer === undefined) continue;
      links.push(makeRelatedLink(peer, kindOf(peerWs)));
    }

    links.sort(compareLinks);
    return { ...summary, kind: kindOf(summary.ws), links };
  });
}

/** Decorate the caller's visible rows with their writable facts. */
export async function decorateWorkspaceFacts<T extends WorkspaceSummary>(
  list: T[],
  facts: WorkspaceFactsStore | undefined,
  ctx: DocAccessContext
): Promise<T[]> {
  return decorateOwnedWorkspaceFacts(list, facts, ctx);
}
