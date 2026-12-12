// The workspace landing's "Export workspace (.zip)" control (#1579 / #1580).
//
// Rendered only when the shell decided this caller may export the workspace
// (`canExportWorkspace`): the control is ABSENT, never disabled, for everyone
// else. The status lives in the shell (one per workspace) so the command
// palette's row and this button share it; a refusal is printed in the host's
// own words under the button.

import type { JSX } from "react";
import { EXPORT_WORKSPACE_LABEL } from "../workspaces/workspace-export";

export interface WorkspaceExportControl {
  busy: boolean;
  /** The last export's refusal or failure, verbatim. Null when there is none. */
  error: string | null;
  onExport: () => void;
}

export function WorkspaceExportButton(props: { control: WorkspaceExportControl }): JSX.Element {
  const { busy, error, onExport } = props.control;
  return (
    <>
      <button
        type="button"
        data-dm-workspace-export
        disabled={busy}
        aria-busy={busy || undefined}
        onClick={onExport}
        className="inline-flex h-8 items-center gap-1 rounded-md border border-zinc-300 bg-white px-3 text-[13px] font-medium text-zinc-700 hover:border-zinc-400 hover:bg-zinc-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:opacity-60"
      >
        {busy ? "Exporting…" : EXPORT_WORKSPACE_LABEL}
      </button>
      {error !== null && error !== "" ? (
        <p role="alert" data-dm-workspace-export-error className="basis-full text-[13px] text-red-700">
          {error}
        </p>
      ) : null}
    </>
  );
}
