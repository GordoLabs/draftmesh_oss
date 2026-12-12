// Settings → Storage: the named datastores a new workspace can be created in,
// then which store keeps each workspace, where (the server's masked label),
// and whether what is saved there survives a restart. A temporary (memory)
// workspace carries the "not saved" notice with the zip export one click away.
//
// An owner adds and removes datastores here, unless the server's operator has
// turned that off (`manageable: false`); everyone else reads the list. A store
// URL goes up once, on add, and is never shown back: rows carry only the
// server's masked label. Workspace stores themselves are never edited here.

import { useState, type JSX } from "react";
import type { WorkspaceSummary } from "@draftmesh/contracts";
import type { DaemonRequest } from "../connection/connection-store";
import type { InstanceCaller } from "./instance-caller";
import { DatastoresBlock } from "./datastores-block";
import { storageFactOf, type StoreKind } from "../workspaces/storage-fact";
import { canExportWorkspace, downloadWorkspaceExport, EXPORT_WORKSPACE_LABEL } from "../workspaces/workspace-export";
import { workspaceDisplayName } from "../workspaces/workspace-label";

export interface StorageSectionProps {
  request: DaemonRequest;
  caller: InstanceCaller;
  workspaces: readonly WorkspaceSummary[];
}

/** What each store kind is called in Settings. */
export const STORE_KIND_LABEL: Readonly<Record<StoreKind, string>> = {
  temp: "Temporary (memory)",
  file: "Folder",
  s3: "S3-compatible bucket",
  github: "GitHub repository",
  postgres: "Postgres",
};

const NONE = "—";

export const NOT_SAVED_NOTICE = "Not saved: this workspace is held in memory and is lost when the server stops.";

function TempRowNotice(props: { request: DaemonRequest; summary: WorkspaceSummary; name: string }): JSX.Element {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const exportable = canExportWorkspace(props.summary);

  async function onExport(): Promise<void> {
    setBusy(true);
    setMessage(null);
    try {
      const outcome = await downloadWorkspaceExport(props.request, props.summary.ws, props.name);
      if (!outcome.ok) setMessage(outcome.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-1 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
      <p>{NOT_SAVED_NOTICE}</p>
      {exportable ? (
        <button
          type="button"
          disabled={busy}
          onClick={() => void onExport()}
          className="mt-2 inline-block rounded bg-amber-800 px-3 py-1 text-xs font-medium text-white hover:bg-amber-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-amber-600 focus-visible:ring-offset-2 disabled:opacity-60"
        >
          {EXPORT_WORKSPACE_LABEL}
        </button>
      ) : (
        <p className="mt-1">An owner or editor can export it.</p>
      )}
      {message !== null ? (
        <p className="mt-1 text-red-700" data-dm-export-error="">
          {message}
        </p>
      ) : null}
    </div>
  );
}

export function StorageSection(props: StorageSectionProps): JSX.Element {
  const rows = [...props.workspaces]
    .map((summary) => ({ summary, name: workspaceDisplayName(summary), fact: storageFactOf(summary) }))
    .sort((a, b) => a.name.localeCompare(b.name));

  return (
    <section aria-labelledby="dm-settings-storage-heading" className="space-y-4">
      <div>
        <h2 id="dm-settings-storage-heading" className="text-lg font-semibold text-zinc-900 dark:text-zinc-100">
          Storage
        </h2>
        <p className="mt-1 text-sm text-zinc-600 dark:text-zinc-400">Where each workspace&apos;s documents are saved.</p>
      </div>
      <DatastoresBlock request={props.request} caller={props.caller} />
      <h3 className="text-[13px] font-semibold text-zinc-900 dark:text-zinc-100">Workspaces</h3>
      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="border-b border-zinc-200 text-xs uppercase text-zinc-500 dark:border-zinc-700">
              <th scope="col" className="py-2 pr-3 font-medium">Workspace</th>
              <th scope="col" className="py-2 pr-3 font-medium">Store</th>
              <th scope="col" className="py-2 pr-3 font-medium">Location</th>
              <th scope="col" className="py-2 font-medium">Saved</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(({ summary, name, fact }) => {
              const writesNotice = typeof summary.writesNotice === "string" ? summary.writesNotice : "";
              const location = fact !== undefined ? fact.label : writesNotice !== "" ? writesNotice : NONE;
              const saved = fact === undefined ? NONE : fact.durable ? "Yes" : "No, lost on restart";
              const temp = fact !== undefined && !fact.durable;
              return [
                <tr key={summary.ws} data-dm-storage-row={summary.ws} className="border-b border-zinc-100 align-top dark:border-zinc-800">
                  <td className="py-2 pr-3 font-medium text-zinc-900 dark:text-zinc-100">{name}</td>
                  <td className="py-2 pr-3">{fact !== undefined ? STORE_KIND_LABEL[fact.kind] : NONE}</td>
                  <td className="break-all py-2 pr-3 text-zinc-600 dark:text-zinc-400">{location}</td>
                  <td className="py-2">{saved}</td>
                </tr>,
                temp ? (
                  <tr key={`${summary.ws}:notice`} data-dm-storage-notice={summary.ws}>
                    <td colSpan={4} className="pb-3">
                      <TempRowNotice request={props.request} summary={summary} name={name} />
                    </td>
                  </tr>
                ) : null,
              ];
            })}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-zinc-500 dark:text-zinc-400">
        An owner can add a datastore here and pick it when creating a workspace. Stores can also be set in{" "}
        <code>draftmesh.config.yml</code> (<code>defaultStore</code>, or <code>workspaces.&lt;name&gt;.store</code>), which
        take effect when the server restarts.
      </p>
    </section>
  );
}
