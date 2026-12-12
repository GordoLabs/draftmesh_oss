import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

/** A DraftMesh site has no folders to register: name the workspace instead (#1182, #1407). */
export const HOSTED_NO_WORKSPACE_MESSAGE =
  "Hosted mode needs a workspace named: pass `--ws <workspace-id>` or set DRAFTMESH_WS.\n" +
  "`draftmesh ws list` shows the workspaces this token can reach.";

interface WorkspaceRow {
  ws: string;
  path: string;
  /**
   * Issue #707 D6: a workspace shared with the person, reached through the
   * cloud. Its `path` is a display name, never a folder, so it can never
   * contain the working directory.
   */
  reach?: "cloud";
  /** Issue #707 D6: a reach row's display name (the `--ws <name>` match). */
  name?: string;
}

export function jsonTextValue(result: CallToolResult): unknown {
  const text = result.content.find((item) => item.type === "text");
  if (text === undefined || text.type !== "text") return null;
  try {
    return JSON.parse(text.text) as unknown;
  } catch {
    return null;
  }
}

export function parseWorkspaceRows(result: CallToolResult): WorkspaceRow[] | null {
  const value = jsonTextValue(result);
  if (!Array.isArray(value)) return null;
  const rows: WorkspaceRow[] = [];
  for (const item of value) {
    if (item === null || typeof item !== "object") return null;
    const rec = item as Record<string, unknown>;
    if (typeof rec["ws"] !== "string" || typeof rec["path"] !== "string") return null;
    rows.push({
      ws: rec["ws"],
      path: rec["path"],
      ...(rec["reach"] === "cloud" ? { reach: "cloud" as const } : {}),
      ...(typeof rec["name"] === "string" ? { name: rec["name"] } : {}),
    });
  }
  return rows;
}

/**
 * Issue #707 D6: what `--ws <value>` names. A registered id or a reach row's
 * cloud id passes through as itself; otherwise a reach row whose display name
 * is exactly `value` resolves to its id (a shared workspace has no folder to
 * be addressed by, and its id is not something a person remembers). Anything
 * else is returned unchanged, so the daemon answers not_found for it as
 * before.
 */
export function resolveWorkspaceFlag(rows: readonly WorkspaceRow[], value: string): string {
  if (rows.some((row) => row.ws === value)) return value;
  const named = rows.filter((row) => row.reach === "cloud" && (row.name ?? row.path) === value);
  return named.length === 1 ? named[0]!.ws : value;
}

function containsPath(root: string, candidate: string, caseSensitive: boolean): boolean {
  const normalize = (value: string): string =>
    caseSensitive ? value : value.toLocaleLowerCase("en-US");
  const normalizedRoot = normalize(path.resolve(root));
  const normalizedCandidate = normalize(path.resolve(candidate));
  return (
    normalizedCandidate === normalizedRoot ||
    normalizedCandidate.startsWith(`${normalizedRoot}${path.sep}`)
  );
}

export interface WorkspaceResolutionSeams {
  cwd: string;
  realpath(value: string): Promise<string>;
  caseSensitive: boolean;
}

export async function resolveWorkspaceFromRows(
  rows: readonly WorkspaceRow[],
  seams: WorkspaceResolutionSeams
): Promise<string | null> {
  const cwd = await seams.realpath(seams.cwd);
  const candidates: Array<{ ws: string; root: string }> = [];
  for (const row of rows) {
    // A reach row's `path` is a display name; realpath would resolve it
    // against the cwd and could match an unrelated folder.
    if (row.reach === "cloud") continue;
    try {
      const root = await seams.realpath(row.path);
      if (containsPath(root, cwd, seams.caseSensitive)) candidates.push({ ws: row.ws, root });
    } catch {
      // A stale/unavailable row cannot contain the real cwd.
    }
  }
  candidates.sort((left, right) => right.root.length - left.root.length);
  return candidates[0]?.ws ?? null;
}

export async function defaultWorkspaceResolution(
  rows: readonly WorkspaceRow[],
  cwd = process.cwd()
): Promise<string | null> {
  return resolveWorkspaceFromRows(rows, {
    cwd,
    realpath: (value) => fs.realpath(value),
    caseSensitive: process.platform !== "win32" && process.platform !== "darwin",
  });
}
