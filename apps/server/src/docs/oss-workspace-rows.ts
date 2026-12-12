// ---------------------------------------------------------------------------
// OSS workspace rows (p2-interfaces §5.4).
//
// The `WorkspaceSummary` an OSS host answers for one MetaStore workspace row,
// and the name rule `POST /v1/workspaces` applies. Phase 2 is a
// single-organization instance: every member and every agent sees every
// workspace, at the capability its role is served at.
//
// The web rejects the WHOLE list when one row is malformed (an empty
// `writesNotice` included), so every field here is always set.
// ---------------------------------------------------------------------------

import type { WorkspaceKind, WorkspaceStorageFact, WorkspaceSummary } from "@draftmesh/contracts";
import { ROLE_CAPABILITY, type Role } from "@draftmesh/engine/policy/types";
import type { WorkspaceRecord } from "@draftmesh/platform/meta/meta-store";

/** The longest workspace name (MetaStore: trimmed, 1..120 chars). */
export const MAX_WORKSPACE_NAME_LENGTH = 120;

/** The row's `writesNotice` for a store label (never empty, whatever the label). */
export function ossWritesNotice(storeLabel: string): string {
  return (
    "Saved by this DraftMesh server (" +
    storeLabel +
    "). DraftMesh writes only the document versions and annotations you save."
  );
}

/**
 * One workspace row for a caller holding `role`. A role served at `edit`
 * reads as `access: "owner"`; anything below is `shared` via the role, naming
 * the capability it is served at. `storage` (Phase 3) is set on the row only
 * when given non-null.
 */
export function ossWorkspaceSummary(
  row: WorkspaceRecord,
  role: Role,
  kind: WorkspaceKind | null,
  storeLabel: string,
  available: boolean,
  storage?: WorkspaceStorageFact | null
): WorkspaceSummary {
  const capability = ROLE_CAPABILITY[role];
  return {
    ws: row.id,
    path: row.name,
    state: "synced",
    syncEnabled: true,
    availability: available ? "available" : "unavailable",
    preexistingGitDetected: false,
    writesNotice: ossWritesNotice(storeLabel),
    kind,
    agentMemoryPolicy: null,
    ...(capability === "edit"
      ? { access: "owner" as const }
      : { access: "shared" as const, via: "role" as const, workspaceCapability: capability }),
    ...(storage !== undefined && storage !== null ? { storage } : {}),
  };
}

export type WorkspaceNameCheck = { ok: true; name: string } | { ok: false; detail: string };

// C0 controls, DEL and C1 controls.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * The workspace-name rule: trimmed, 1..120 characters, no `/`, no control
 * characters. Anything that is not a string fails (a request body is
 * untrusted). The returned `name` is the trimmed one to store.
 */
export function validateWorkspaceName(raw: unknown): WorkspaceNameCheck {
  if (typeof raw !== "string") return { ok: false, detail: "Workspace name must be a string." };
  const name = raw.trim();
  if (name.length === 0) return { ok: false, detail: "Workspace name must not be empty." };
  if (name.length > MAX_WORKSPACE_NAME_LENGTH) {
    return { ok: false, detail: `Workspace name must be at most ${MAX_WORKSPACE_NAME_LENGTH} characters.` };
  }
  if (name.includes("/")) return { ok: false, detail: "Workspace name must not contain '/'." };
  if (CONTROL_CHARS.test(name)) return { ok: false, detail: "Workspace name must not contain control characters." };
  return { ok: true, name };
}
