import type { DaemonInfo } from "@draftmesh/contracts";

export function daemonBuildLabel(info: DaemonInfo): string {
  const buildCommit = "buildCommit" in info && typeof info.buildCommit === "string"
    ? info.buildCommit
    : undefined;
  return buildCommit ? `${info.version}+${buildCommit.slice(0, 8)}` : info.version;
}
