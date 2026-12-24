// Reads what the server printed: the first-boot log of deploy/terraform/modules/bootstrap, and the
// DraftMesh container's own log.
import { COMPOSE, rootSh } from "./shell";

const STATE_MARK = "@@draftmesh-deployer-state";

/** The target's boot log, followed by whether the containers run and what cloud-init says. */
export const bootCommand = (bootLogCommand: string): string => `{ ${bootLogCommand}
} 2>&1; ${rootSh(
  `echo; echo "${STATE_MARK}"; echo "running="$(${COMPOSE} ps --services --status running 2>/dev/null); cloud-init status 2>/dev/null; exit 0`,
)}`;

export interface BootState {
  verdict: "running" | "done" | "failed";
  /** The last lines, cleaned for display. */
  lines: string[];
  /** The script could not download the image. */
  imageMissing: boolean;
}

// bootstrap.sh prints progress and its fatal errors with the same prefix; these are the fatal ones.
const FATAL = [
  /^run as root/,
  /^the data disk .* did not appear/,
  /^could not probe /,
  / has no filesystem UUID/,
  /^install (curl|git)\b/,
  /^Docker is installed but not running/,
  /^could not pull [^;]*$/,
];

function clean(raw: string): string[] {
  return raw
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b\[[0-?]*[ -/]*[@-~]|\u001b[@-_]/g, "")
    .split("\n")
    // A progress bar rewrites its line; only the last version counts.
    .map((line) => line.replace(/\r+$/, "").split("\r").pop()!)
    .map((line) => line.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "").trimEnd())
    // Google Cloud's journal prefix.
    .map((line) => line.replace(/^.*google_metadata_script_runner\S*: /, "").replace(/^.*?startup-script: /, ""))
    .filter((line) => line.trim() !== "");
}

export function readBoot(output: string): BootState {
  const [log = "", state = ""] = output.split(STATE_MARK);
  const all = clean(log);
  let verdict: BootState["verdict"] = "running";
  let imageMissing = false;
  // Google Cloud runs the script on every boot, so the last word counts.
  for (const line of [...all].reverse()) {
    const said = /draftmesh-bootstrap: (.*)$/.exec(line)?.[1];
    if (said?.startsWith("started")) verdict = "done";
    else if (said !== undefined) {
      if (FATAL.some((pattern) => pattern.test(said))) verdict = "failed";
      imageMissing = verdict === "failed" && said.startsWith("could not pull");
    } else if (/(?:^|startup-script"?:? ?)(?:failed with error: )?exit status [1-9]\d*$/.test(line)) verdict = "failed";
    else continue;
    break;
  }
  const running = /^running=(.*)$/m.exec(state)?.[1]?.split(/\s+/) ?? [];
  if (running.includes("draftmesh") && running.includes("caddy")) verdict = "done";
  // Most failures inside the script end it without a message of its own; cloud-init reports those.
  else if (verdict === "running" && /^status: error/m.test(state)) verdict = "failed";

  const lines = all
    // The script's last line names a command, which is not for this app's users.
    .map((line) => line.replace(/(draftmesh-bootstrap: started)\b.*/, "$1"))
    .map((line) => (line.length > 300 ? `${line.slice(0, 300)}...` : line))
    .slice(-8);
  return { verdict, lines, imageMissing };
}

/** The lines readSetupLink needs. `since` is the server's own time, as printed by RESTART. */
export const setupLogCommand = (since?: string): string => rootSh(
  `${COMPOSE} logs --no-color --no-log-prefix ${since ? `--since ${since} ` : ""}draftmesh 2>&1 | grep -E "/auth/setup\\?token=|DraftMesh is running at" | tail -n 50`,
);

export const RESTART = rootSh(
  `since=$(date -u +%Y-%m-%dT%H:%M:%S.%NZ); ${COMPOSE} restart draftmesh || exit 1; echo "since=$since"`,
);
export const restartedAt = (stdout: string): string | null =>
  /^since=(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z)\s*$/m.exec(stdout)?.[1] ?? null;

export const RESTART_CADDY = rootSh(`${COMPOSE} restart caddy`);

/**
 * The newest setup link. DraftMesh prints one on each start while there is no owner, and then
 * "DraftMesh is running at", so a start that printed only the latter needs no setup.
 * `started`: a start has been seen, so a missing link is not going to come.
 */
export function readSetupLink(output: string, domain: string): { link: string | null; started: boolean } {
  let link: string | null = null;
  let started = false;
  let afterStart = false;
  for (const raw of output.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("DraftMesh is running at")) {
      if (afterStart) link = null;
      started = afterStart = true;
    } else if (/^https?:\/\/\S+$/.test(line) && URL.canParse(line)) {
      const url = new URL(line);
      if (url.pathname !== "/auth/setup" || !url.searchParams.get("token")) continue;
      link = url.origin === `https://${domain}` ? url.href : null;
      afterStart = false;
    }
  }
  return { link, started };
}
