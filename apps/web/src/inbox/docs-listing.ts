// Pure derivations behind the recent-documents section: what "recent" honestly
// means here, and how many documents a folder holds.
//
// DOM-free and store-free, like inbox-partition.ts — the screen renders what
// this returns, and the interesting rules are testable without React.
//
// ------------------------------------------------------------------------
// THE RECENTS RULE, and why it has two bases
// ------------------------------------------------------------------------
// `DocListItem.modifiedAt` is OPTIONAL on the wire and its presence is a
// property of the HOST, not of the document: the local daemon stats each file
// and stamps `stat.mtime` (apps/daemon/src/docs/list.ts), while the cloud
// backend store deliberately omits it (apps/server/src/docs/backend-doc-store.ts).
// So a host that stats files can genuinely order by edit time, and one whose
// store omits the field cannot.
//
// Rather than fabricate an order and label it "Recent", this picks a basis and
// says which one it used:
//
//   "modified"  — EVERY doc carries a modifiedAt. Newest first. The section can
//                 honestly be called "Recently edited".
//   "waiting"   — one or more docs carry none. Time is then unknowable for part
//                 of the list, so no time claim is made at all: the documents
//                 with something waiting on the reader come first (in the
//                 inbox's own order), then everything else alphabetically.
//
// The all-or-nothing test is deliberate. A partially-dated list sorted by date
// and headed "Recently edited" would be a claim about the undated half that
// nothing supports; one absent timestamp is enough to drop the whole section to
// the basis that needs none.

import type { DocListItem } from "@draftmesh/contracts";
import type { TreeFolderNode, TreeNode } from "../workspaces/doc-tree";

/** Which rule produced a recents list — the screen labels the section from it. */
export type RecentsBasis = "modified" | "waiting";

export interface RecentsResult {
  basis: RecentsBasis;
  docs: DocListItem[];
}

function byPath(a: DocListItem, b: DocListItem): number {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

/**
 * The Recents list: at most `limit` documents, plus the basis used.
 *
 * `waitingPaths` is the inbox's document paths in the inbox's own order (most
 * urgent first). It is consulted ONLY on the "waiting" basis — on the
 * "modified" basis the timestamps are the whole answer, and re-ranking them by
 * what is in the queue would produce a list that is neither one thing nor the
 * other.
 */
export function recentDocs(
  docs: readonly DocListItem[],
  waitingPaths: readonly string[],
  limit: number
): RecentsResult {
  if (docs.length === 0) return { basis: "waiting", docs: [] };

  const allDated = docs.every((doc) => doc.modifiedAt !== undefined);
  if (allDated) {
    const sorted = [...docs].sort((a, b) => {
      // Descending by the ISO string, which sorts correctly as text for the
      // `toISOString()` form the daemon emits (fixed width, UTC, zero-padded).
      // Ties fall back to the path so the order is total and stable.
      const at = a.modifiedAt ?? "";
      const bt = b.modifiedAt ?? "";
      if (at !== bt) return at < bt ? 1 : -1;
      return byPath(a, b);
    });
    return { basis: "modified", docs: sorted.slice(0, limit) };
  }

  // Waiting basis: inbox order first, then everything else by path. A path in
  // `waitingPaths` that names no document in the list is skipped rather than
  // fabricated — the inbox and the doc list are two sweeps and can disagree
  // for a moment.
  const byPathIndex = new Map(docs.map((doc) => [doc.path, doc] as const));
  const picked: DocListItem[] = [];
  const takenPaths = new Set<string>();
  for (const path of waitingPaths) {
    if (takenPaths.has(path)) continue;
    const doc = byPathIndex.get(path);
    if (doc === undefined) continue;
    takenPaths.add(path);
    picked.push(doc);
    if (picked.length >= limit) return { basis: "waiting", docs: picked };
  }
  const rest = docs.filter((doc) => !takenPaths.has(doc.path)).sort(byPath);
  return { basis: "waiting", docs: [...picked, ...rest].slice(0, limit) };
}

/**
 * How many documents sit under `folder`, at any depth. Recursive on purpose:
 * the row says "27 documents" about the whole subtree, which is what a user
 * about to tap into it wants to know — a count of the folder's immediate
 * children would call a folder holding three subfolders and no loose files
 * "0 documents".
 */
export function folderDocCount(folder: TreeFolderNode): number {
  let count = 0;
  for (const child of folder.children) {
    count += child.kind === "leaf" ? 1 : folderDocCount(child);
  }
  return count;
}

/** The folder nodes at one level, in the tree's own order (folders sort first). */
export function foldersOf(nodes: readonly TreeNode[]): TreeFolderNode[] {
  return nodes.filter((node): node is TreeFolderNode => node.kind === "folder");
}

/**
 * Walk `roots` down `stack` (a list of folder path segments-as-full-paths, e.g.
 * `["specs", "specs/api"]`), returning the folders actually resolved.
 *
 * TRUNCATING, NOT FAILING. The screen holds its drill-down as PATHS rather than
 * as node objects precisely so a re-render over a freshly drained doc list
 * cannot leave it pointing at nodes from a previous tree — and a folder that
 * has since disappeared (a workspace switch, a sweep that removed its last
 * file) simply ends the walk, leaving the user at the deepest level that still
 * exists rather than on a screen describing a folder that is gone.
 */
export function resolveFolderStack(
  roots: readonly TreeNode[],
  stack: readonly string[]
): TreeFolderNode[] {
  const resolved: TreeFolderNode[] = [];
  let level: readonly TreeNode[] = roots;
  for (const path of stack) {
    const folder = foldersOf(level).find((candidate) => candidate.path === path);
    if (folder === undefined) break;
    resolved.push(folder);
    level = folder.children;
  }
  return resolved;
}

/**
 * The recents heading, exported so the rule is assertable without a DOM.
 *
 * Three headings, one per thing that is actually true of the rows below:
 * "Recently edited" only on the timestamped basis; "Waiting on you, then A–Z"
 * only when at least one row IS waiting on the reader; plain "A–Z" otherwise —
 * which is the ordinary case, since an empty queue is what a caught-up user
 * has.
 */
export function recentsHeading(basis: RecentsBasis, someWaiting: boolean): string {
  if (basis === "modified") return "Recently edited";
  return someWaiting ? "Waiting on you, then A–Z" : "A–Z";
}
