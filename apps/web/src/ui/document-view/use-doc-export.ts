import { useState } from "react";
import { docFormatForPath, supportsMarkers } from "@draftmesh/contracts";
import type { DaemonRequest } from "../../connection/connection-store";
import { browserTimeZone, downloadDocExport } from "../../workspaces/doc-export";
import type { DocExportFormat } from "../../workspaces/doc-export";
import type { DocReadState } from "../../workspaces/doc-read-store";

/**
 * The export (Word / PDF download) state of `DocumentView`, moved verbatim
 * (#1407 Phase 3). Called at the position the group held in the component.
 * `flushNow` is declared later in the component, so the call site passes a
 * wrapper that reads it only when an export runs.
 */
export function useDocExport({
  state,
  request,
  flushNow,
}: {
  state: DocReadState;
  request: DaemonRequest;
  flushNow: () => Promise<{ ok: boolean }>;
}) {
  // ---------------------------------------------------------------------------
  // Export (Word / PDF download). Host-independent — works local and cloud —
  // because the bytes travel through `request` (bearer/cookie handled there)
  // and reach the browser as a blob download, never a plain <a href>.
  // ---------------------------------------------------------------------------
  const [exportMenuOpen, setExportMenuOpen] = useState(false);
  const [exportBusy, setExportBusy] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  // #1186 U3 (D11): "Include the sign-off record" in the export. `null`
  // follows the default — ticked exactly when the loaded document carries an
  // approval marker; a format without markers still offers the box (the record
  // also states version, fingerprint and time) but defaults it off. The
  // explicit choice is per document: the seed effect resets it on a doc change.
  const [includeSignoffRecord, setIncludeSignoffRecord] = useState<boolean | null>(null);
  const signoffRecordDefault =
    state.status === "loaded" &&
    supportsMarkers(docFormatForPath(state.path)) &&
    state.markers.some((m) => m.type === "approval");
  const signoffRecordEffective = includeSignoffRecord ?? signoffRecordDefault;
  const runExport = async (format: DocExportFormat): Promise<void> => {
    if (state.status !== "loaded" || exportBusy) return;
    setExportMenuOpen(false);
    setExportBusy(true);
    setExportError(null);
    if (!(await flushNow()).ok) {
      setExportBusy(false);
      setExportError("Save your edits before exporting");
      return;
    }
    const tz = browserTimeZone();
    const outcome = await downloadDocExport(request, state.ws, state.path, format, {
      record: signoffRecordEffective,
      ...(tz !== undefined ? { tz } : {}),
    });
    setExportBusy(false);
    if (!outcome.ok) setExportError(outcome.message);
  };

  return {
    exportBusy,
    exportError,
    setIncludeSignoffRecord,
    signoffRecordEffective,
    runExport,
  };
}
