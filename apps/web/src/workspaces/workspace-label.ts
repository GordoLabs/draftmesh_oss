// Human display label for a workspace (issue #89).
//
// On a local daemon `path` is the workspace folder on disk, so its basename
// is the name. On the cloud host `path` carries the ACCT-002 display name,
// which degrades to the raw workspace id for unnamed legacy rows
// (create-on-first-push seeds name = id). A ULID is not a name — wherever the
// derived label would just repeat the workspace id, degrade to a human label
// instead. The id stays available as secondary detail (tooltips, subtitles),
// never as the title.

import type { WorkspaceSummary } from "@draftmesh/contracts";

/** Last non-empty path segment — same rule as the picker's row title. */
export function folderBasename(path: string): string {
  const segments = path.split("/").filter((s) => s.length > 0);
  return segments.length > 0 ? segments[segments.length - 1]! : path;
}

/** What an unnamed workspace is called anywhere a name is displayed. */
export const UNNAMED_WORKSPACE_LABEL = "Unnamed workspace";

/** The workspace's display label: folder basename, never the raw id. */
export function workspaceDisplayName(
  summary: Pick<WorkspaceSummary, "ws" | "path">
): string {
  const base = folderBasename(summary.path);
  return base === summary.ws ? UNNAMED_WORKSPACE_LABEL : base;
}
