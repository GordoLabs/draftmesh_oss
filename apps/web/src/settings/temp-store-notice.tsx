// The standing temp-store notice for the editor and the landing: a workspace
// held in memory loses its documents when the server stops. It never
// dismisses; the zip export is offered beside it to whoever may export.

import { useState, type JSX } from "react";
import type { WorkspaceSummary } from "@draftmesh/contracts";
import type { DaemonRequest } from "../connection/connection-store";
import { storageFactOf } from "../workspaces/storage-fact";
import { canExportWorkspace, downloadWorkspaceExport } from "../workspaces/workspace-export";
import { workspaceDisplayName } from "../workspaces/workspace-label";

export interface TempStoreNoticeProps {
  request: DaemonRequest;
  summary: WorkspaceSummary | undefined;
}

export const TEMP_STORE_NOTICE_TEXT = "Temporary workspace: documents are not saved when the server stops.";

/** Renders null unless storageFactOf(summary)?.durable === false. Standing: no dismiss. */
export function TempStoreNotice(props: TempStoreNoticeProps): JSX.Element | null {
  // Busy and outcome belong to the workspace they were for: a standing banner
  // that stays mounted across a workspace switch never shows A's result on B.
  const [busyWs, setBusyWs] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<{ ws: string; text: string } | null>(null);
  const summary = props.summary;
  if (summary === undefined || storageFactOf(summary)?.durable !== false) return null;
  const exportable = canExportWorkspace(summary);
  const ws = summary.ws;
  const name = workspaceDisplayName(summary);

  const busy = busyWs === ws;
  const outcomeText = outcome !== null && outcome.ws === ws ? outcome.text : null;

  async function onExport(): Promise<void> {
    setBusyWs(ws);
    setOutcome(null);
    try {
      const result = await downloadWorkspaceExport(props.request, ws, name);
      setOutcome({ ws, text: result.ok ? `Exported ${result.filename}.` : result.message });
    } finally {
      setBusyWs((cur) => (cur === ws ? null : cur));
    }
  }

  // Look: the compact amber banner of ui/document-view/banners.tsx.
  return (
    <div
      role="status"
      data-dm-temp-store-notice=""
      className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-amber-200 bg-amber-50 px-4 py-2 text-sm text-amber-800"
    >
      <span className="min-w-0 break-words">{TEMP_STORE_NOTICE_TEXT}</span>
      {exportable ? (
        <button
          type="button"
          disabled={busy}
          onClick={() => void onExport()}
          className="inline-block shrink-0 rounded bg-amber-800 px-3 py-1 text-xs font-medium text-white hover:bg-amber-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-600 focus-visible:ring-offset-2 disabled:opacity-60"
        >
          Export (.zip)
        </button>
      ) : (
        <span>Ask an owner or editor to export it.</span>
      )}
      {outcomeText !== null ? (
        <span className="basis-full text-xs" data-dm-temp-store-outcome="">
          {outcomeText}
        </span>
      ) : null}
    </div>
  );
}
