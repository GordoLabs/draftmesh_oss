// What this browser remembers about the Files pane: how rows are named and
// ordered, the pane's width, which folders are open and which documents are
// pinned. All of it is a per-person view of the workspace, so it lives in
// `localStorage` and never travels. Reads validate every field and every access
// is wrapped (a locked-down browser throws on `localStorage` itself): with no
// usable storage the pane works and simply forgets.

export type FileTreeLabels = "titles" | "names";
export type FileTreeSort = "name" | "recent";

export interface FileTreeView {
  labels: FileTreeLabels;
  sort: FileTreeSort;
}

export const DEFAULT_FILE_TREE_VIEW: FileTreeView = { labels: "titles", sort: "name" };

const VIEW_KEY = "dm.fileTree.view";
const WIDTH_KEY = "dm.fileTree.width";
const OPEN_PREFIX = "dm.fileTree.open.";
const PINS_PREFIX = "dm.pinnedDocs.";
/** Enough for any tree a person opens by hand, and a bound on a runaway one. */
const MAX_PATHS = 500;

function read(key: string): unknown {
  try {
    const raw = window.localStorage.getItem(key);
    return raw === null ? null : (JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
}

function write(key: string, value: unknown): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Quota, private mode, a disabled store: nothing is remembered.
  }
}

function readPaths(key: string): string[] {
  const value = read(key);
  if (!Array.isArray(value)) return [];
  const paths = value.filter((p): p is string => typeof p === "string" && p !== "");
  return [...new Set(paths)].slice(0, MAX_PATHS);
}

export function readFileTreeView(): FileTreeView {
  const value = read(VIEW_KEY) as Partial<FileTreeView> | null;
  return {
    labels: value?.labels === "names" ? "names" : "titles",
    sort: value?.sort === "recent" ? "recent" : "name",
  };
}

export function writeFileTreeView(view: FileTreeView): void {
  write(VIEW_KEY, view);
}

export function readFilesPaneWidth(): number | null {
  const value = read(WIDTH_KEY);
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function writeFilesPaneWidth(px: number): void {
  write(WIDTH_KEY, px);
}

/** The folder paths left open in `ws`. */
export function readOpenFolders(ws: string): string[] {
  return readPaths(OPEN_PREFIX + ws);
}

export function writeOpenFolders(ws: string, folders: readonly string[]): void {
  write(OPEN_PREFIX + ws, folders.slice(0, MAX_PATHS));
}

/** The documents pinned in `ws`, in the order they were pinned. */
export function readPinnedDocs(ws: string): string[] {
  return readPaths(PINS_PREFIX + ws);
}

export function writePinnedDocs(ws: string, paths: readonly string[]): void {
  write(PINS_PREFIX + ws, paths.slice(0, MAX_PATHS));
}

/** A pin follows its document through a rename or a move. */
export function renamePinnedDoc(ws: string, from: string, to: string): void {
  const pins = readPinnedDocs(ws);
  if (!pins.includes(from)) return;
  writePinnedDocs(ws, [...new Set(pins.map((p) => (p === from ? to : p)))]);
}
