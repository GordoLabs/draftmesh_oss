// Pure path-list → tree builder (WEB-007).
//
// DOM-free, no React, no fetch. O(total segments). This is the only place
// workspace-relative path strings become a folder/document hierarchy.
//
// Invariants:
// - Split on "/" and DROP empty segments (.filter((s) => s.length > 0)) so
//   leading/trailing/duplicate "/" never fabricates a phantom empty-named
//   folder. The idiom mirrors folderName() in workspace-screens.tsx.
// - Last segment → leaf; all preceding segments → folder chain, walked with a
//   Map<accumulated-path, TreeFolderNode> so siblings sharing an ancestor
//   collapse to exactly one folder node (no "x", "x/y" duplicates).
// - A leaf's .path is the ORIGINAL full path from the wire, not re-joined from
//   the filtered segments — re-joining a//b.md would change the value passed to
//   onOpenDoc. store doc.path directly.
// - De-dupe: docs-store already de-dupes across pages via seenPaths; a repeated
//   leaf path here would simply overwrite — acceptable.
// - Ordering: folders before leaves at each level, then by what the row SHOWS
//   (`labelOf`), case-insensitively and with numbers in numeric order, so
//   "ADR 2" sits above "ADR 10". A README leads its folder. `rankOf` can put
//   documents ahead of that order (the pane's "Recently opened first").
// - A path with 0 non-empty segments is skipped defensively (cannot key a leaf).
//
// visibleNodes() flattens the tree to the currently-visible nodes in DOM order,
// respecting the expanded-set. Used by DocumentTree's keyboard/roving model:
// collapsed subtrees are not returned, keeping the DOM bounded (NFR §73).

import type { DocListItem } from "@draftmesh/contracts";

export interface TreeFolderNode {
  kind: "folder";
  /** Last path segment, e.g. "api". Rendered for the user; never in telemetry. */
  name: string;
  /** Workspace-relative folder path, e.g. "specs/api". Rendered; never in telemetry. */
  path: string;
  /** Child nodes — folders first (sorted by name), then leaves (sorted by name). */
  children: TreeNode[];
}

export interface TreeLeafNode {
  kind: "leaf";
  /** Filename, e.g. "auth.md". */
  name: string;
  /**
   * Full workspace-relative path, e.g. "specs/api/auth.md". Passed to
   * onOpenDoc verbatim — this is the original wire path, never re-joined.
   */
  path: string;
  /** Carries optional byteSize/modifiedAt; tolerate absent without breaking. */
  doc: DocListItem;
}

export type TreeNode = TreeFolderNode | TreeLeafNode;

export interface DocTreeOrder {
  /** The text a document's row shows. Defaults to its file name. */
  labelOf?: (doc: DocListItem) => string;
  /** Lower comes first; documents without a rank follow the ranked ones. */
  rankOf?: (doc: DocListItem) => number | undefined;
}

const NATURAL = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

/** Natural order, falling back to code units so that equal-looking names never tie. */
function compareNames(a: string, b: string): number {
  return NATURAL.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
}

/** A path's last segment. */
export function fileNameOfPath(path: string): string {
  return path.split("/").filter((s) => s.length > 0).at(-1) ?? path;
}

const isReadme = (name: string): boolean => /^readme\.(md|markdown)$/i.test(name);

/**
 * The documents a typed filter keeps: every word must occur in the document's
 * title or file name. Folder names are left out on purpose, or one word would
 * keep everything under the folder it names.
 */
export function filterDocs(docs: readonly DocListItem[], filter: string): DocListItem[] {
  const words = filter.toLowerCase().split(/\s+/).filter((w) => w !== "");
  return docs.filter((doc) => {
    const hay = `${doc.title ?? ""}\n${fileNameOfPath(doc.path)}`.toLowerCase();
    return words.every((word) => hay.includes(word));
  });
}

/**
 * Build the root child list from a flat DocListItem[]. Pure, O(total segments).
 * Folders before leaves at each level; see the ordering invariant above.
 */
export function buildDocTree(docs: readonly DocListItem[], order: DocTreeOrder = {}): TreeNode[] {
  // foldersByPath tracks all folders keyed on their accumulated workspace-relative
  // path, so every level of the hierarchy shares a single canonical node.
  const foldersByPath = new Map<string, TreeFolderNode>();

  // Temporary accumulation: children lists are keyed by their parent's path
  // ("" for the root). We collect raw nodes here, then sort at the end.
  const childrenByParent = new Map<string, TreeNode[]>();

  // Ensure a children array exists for a parent.
  function childrenOf(parentPath: string): TreeNode[] {
    let list = childrenByParent.get(parentPath);
    if (list === undefined) {
      list = [];
      childrenByParent.set(parentPath, list);
    }
    return list;
  }

  /** Ensure a folder node exists at a given path, creating the whole chain. */
  function ensureFolder(segments: string[], index: number, parentPath: string): TreeFolderNode {
    const segment = segments[index]!;
    const folderPath = parentPath === "" ? segment : `${parentPath}/${segment}`;
    const existing = foldersByPath.get(folderPath);
    if (existing !== undefined) return existing;

    // New folder node — children array filled in later.
    const folder: TreeFolderNode = {
      kind: "folder",
      name: segment,
      path: folderPath,
      children: [], // populated in the sort pass at the end
    };
    foldersByPath.set(folderPath, folder);
    // Register as a child of the parent level.
    childrenOf(parentPath).push(folder);
    return folder;
  }

  for (const doc of docs) {
    // Drop empty segments: tolerates leading/trailing/duplicate "/" without
    // fabricating phantom empty-named folders.
    const segments = doc.path.split("/").filter((s) => s.length > 0);
    if (segments.length === 0) continue; // skip empty/unsegmented path

    if (segments.length === 1) {
      // Bare filename at the root level.
      const leaf: TreeLeafNode = {
        kind: "leaf",
        name: segments[0]!,
        path: doc.path, // original wire path preserved verbatim
        doc,
      };
      childrenOf("").push(leaf);
      continue;
    }

    // Walk the folder chain for all segments except the last.
    let parentPath = "";
    for (let i = 0; i < segments.length - 1; i++) {
      ensureFolder(segments, i, parentPath);
      parentPath = parentPath === "" ? segments[i]! : `${parentPath}/${segments[i]!}`;
    }

    // Final segment = the leaf.
    const leaf: TreeLeafNode = {
      kind: "leaf",
      name: segments[segments.length - 1]!,
      path: doc.path, // original wire path preserved verbatim
      doc,
    };
    childrenOf(parentPath).push(leaf);
  }

  function compareLeaves(a: TreeLeafNode, b: TreeLeafNode): number {
    const rank =
      (order.rankOf?.(a.doc) ?? Number.MAX_SAFE_INTEGER) - (order.rankOf?.(b.doc) ?? Number.MAX_SAFE_INTEGER);
    if (rank !== 0) return rank;
    const readme = Number(isReadme(b.name)) - Number(isReadme(a.name));
    if (readme !== 0) return readme;
    return (
      compareNames(order.labelOf?.(a.doc) ?? a.name, order.labelOf?.(b.doc) ?? b.name) ||
      compareNames(a.name, b.name)
    );
  }

  // Sort each level: folders before leaves.
  // Write sorted children into each folder node and return the root list.
  function sortedChildren(parentPath: string): TreeNode[] {
    const nodes = childrenByParent.get(parentPath) ?? [];
    const folders = nodes.filter((n): n is TreeFolderNode => n.kind === "folder");
    const leaves = nodes.filter((n): n is TreeLeafNode => n.kind === "leaf");
    folders.sort((a, b) => compareNames(a.name, b.name));
    leaves.sort(compareLeaves);
    return [...folders, ...leaves];
  }

  // Wire the sorted children into every folder node.
  for (const [path, folder] of foldersByPath) {
    folder.children = sortedChildren(path);
  }

  // Return the root-level sorted list.
  return sortedChildren("");
}

/**
 * Every folder-disclosure key needed to reveal `dirPath` in workspace `ws`:
 * the folder itself plus each of its ancestors, since a collapsed ancestor
 * keeps the whole subtree out of the DOM. For `a/b/c` that is
 * `ws::folder::a`, `ws::folder::a/b`, `ws::folder::a/b/c`.
 *
 * The key form MUST match the `nodeKey` built in document-tree.tsx
 * (`${ws}::folder::${node.path}`) — the composite namespaces disclosure by
 * workspace so same-named folders in two workspaces expand independently.
 *
 * `dirPath` is expected already normalized (no empty segments); an empty
 * path yields no keys.
 */
export function folderDisclosureKeys(ws: string, dirPath: string): string[] {
  const segments = dirPath.split("/").filter((segment) => segment !== "");
  const keys: string[] = [];
  let accumulated = "";
  for (const segment of segments) {
    accumulated = accumulated === "" ? segment : `${accumulated}/${segment}`;
    keys.push(`${ws}::folder::${accumulated}`);
  }
  return keys;
}

/**
 * Flatten the tree to the currently-VISIBLE nodes in DOM order, honoring an
 * expanded-set. Collapsed subtrees are omitted (kept out of the DOM — NFR §73).
 * Used by DocumentTree's roving-tabindex model to determine keyboard navigation order.
 *
 * @param roots    Root-level nodes for one workspace (from buildDocTree).
 * @param isExpanded   Returns true when a folder's path is in the expanded set.
 */
export function visibleNodes(
  roots: TreeNode[],
  isExpanded: (folderPath: string) => boolean
): Array<{ node: TreeNode; level: number }> {
  const result: Array<{ node: TreeNode; level: number }> = [];

  function walk(nodes: TreeNode[], level: number): void {
    for (const node of nodes) {
      result.push({ node, level });
      if (node.kind === "folder" && isExpanded(node.path)) {
        walk(node.children, level + 1);
      }
    }
  }

  walk(roots, 0);
  return result;
}
