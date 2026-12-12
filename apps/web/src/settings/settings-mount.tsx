// The shell's lazy mount of the Settings destination. It composes the four
// sections into `SettingsPanel`; the shell imports this file only through
// `lazy(() => import(...))`, so the panel and its sections stay out of the
// startup chunk (bundle-boundaries.ts).
//
// Every section is listed for every caller: these are read surfaces, and each
// section gates its own owner-only controls on `caller`.

import type { JSX } from "react";
import type { WorkspaceSummary } from "@draftmesh/contracts";
import type { DaemonRequest } from "../connection/connection-store";
import type { CloudAuthStore } from "../workspaces/cloud-auth-store";
import { useInstanceCaller } from "./instance-caller";
import { writeSettingsRoute, type SettingsSectionId } from "./settings-route";
import { SettingsPanel, type SettingsSectionDef } from "./settings-panel";
import { MembersSection } from "./members-section";
import { AgentsSection } from "./agents-section";
import { PolicySection } from "./policy-section";
import { StorageSection } from "./storage-section";

export interface SettingsMountProps {
  request: DaemonRequest;
  cloudAuthStore: CloudAuthStore;
  /** The shell's loaded workspace list. */
  workspaces: readonly WorkspaceSummary[];
  /** The shell's selected workspace: Policy opens on it. */
  selectedWs: string | null;
  active: SettingsSectionId;
}

export function SettingsMount(props: SettingsMountProps): JSX.Element {
  const { request, workspaces, selectedWs } = props;
  const caller = useInstanceCaller(request, props.cloudAuthStore);
  const sections: SettingsSectionDef[] = [
    { id: "members", label: "Members", render: () => <MembersSection request={request} caller={caller} /> },
    { id: "agents", label: "Agents", render: () => <AgentsSection request={request} caller={caller} /> },
    {
      id: "policy",
      label: "Policy",
      render: () => (
        <PolicySection request={request} caller={caller} workspaces={workspaces} initialWs={selectedWs} />
      ),
    },
    { id: "storage", label: "Storage", render: () => <StorageSection request={request} caller={caller} workspaces={workspaces} /> },
  ];
  return (
    <SettingsPanel
      sections={sections}
      active={props.active}
      onSelect={(id) => writeSettingsRoute(id)}
      onClose={() => writeSettingsRoute(null)}
    />
  );
}

export default SettingsMount;
