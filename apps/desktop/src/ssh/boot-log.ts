// Reads what the server printed: the first-boot log of deploy/terraform/modules/bootstrap, and the
// DraftMesh container's own log.
import { COMPOSE, INSTALL_DIR, quote, rootSh } from "./shell";

const STATE_MARK = "@@draftmesh-deployer-state";
const SCRIPT = `${INSTALL_DIR}/bootstrap.sh`;
const RERUN_LOG = `${INSTALL_DIR}/install-again.log`;
/** Matches the script itself, started by the first boot or by rerunInstall, and no shell that only mentions it. */
const INSTALLING = `pgrep -fx "bash ${SCRIPT}" >/dev/null 2>&1`;

/** The target's boot log, followed by whether the containers run and what cloud-init says. */
export const bootCommand = (bootLogCommand: string): string => `{ ${bootLogCommand}
} 2>&1; ${rootSh(
  `echo; echo "${STATE_MARK}"; ${INSTALLING} && echo "installing=yes"; echo "running="$(${COMPOSE} ps --services --status running 2>/dev/null); cloud-init status 2>/dev/null; exit 0`,
)}`;

/**
 * Runs the installed script again, detached, with its output in a file only root can read. The file is
 * emptied before the answer, so rerunLogCommand never shows an earlier run.
 */
export const RERUN_INSTALL = rootSh(`$S sh -c ${quote([
  `[ -f ${SCRIPT} ] || { echo "rerun=missing"; exit 0; }`,
  // The first boot unpacks the script before it runs it, so a log older than the script is not that run's.
  `if ${INSTALLING}; then if [ ${RERUN_LOG} -nt ${SCRIPT} ]; then echo "rerun=started"; else echo "rerun=booting"; fi; exit 0; fi`,
  `umask 077`,
  `rm -f ${RERUN_LOG}`,
  `: > ${RERUN_LOG} || exit 1`,
  // Closing the connection must not end it.
  `trap "" HUP`,
  // Most failures inside the script end it without a message.
  `setsid sh -c ${quote(`bash ${SCRIPT} || echo "exit status $?"`)} >> ${RERUN_LOG} 2>&1 < /dev/null & echo "rerun=started"`,
].join("; "))}`);

/** `booting`: the first boot's own run is still going, so its log is the one to follow. */
export const rerunState = (stdout: string): "started" | "booting" | "missing" | null =>
  (/^rerun=(started|booting|missing)\s*$/m.exec(stdout)?.[1] as "started" | "booting" | "missing" | undefined) ?? null;

/** Without the containers and cloud-init: both still tell of the first boot. */
export const rerunLogCommand = rootSh(`$S tail -n 40 ${RERUN_LOG} 2>&1; exit 0`);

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
    if (said === undefined) {
      // The script's own last message, further up, may say why.
      if (/(?:^|startup-script"?:? ?)(?:failed with error: )?exit status [1-9]\d*$/.test(line)) verdict = "failed";
      continue;
    }
    const fatal = FATAL.some((pattern) => pattern.test(said));
    imageMissing = fatal && said.startsWith("could not pull");
    if (verdict === "running") verdict = said.startsWith("started") ? "done" : fatal ? "failed" : "running";
    break;
  }
  const running = /^running=(.*)$/m.exec(state)?.[1]?.split(/\s+/) ?? [];
  if (running.includes("draftmesh") && running.includes("caddy")) verdict = "done";
  // Most failures inside the script end it without a message of its own; cloud-init reports those.
  else if (verdict === "running" && /^status: error/m.test(state)) verdict = "failed";
  // The script is running right now, so whatever failed was an earlier run.
  if (verdict === "failed" && /^installing=yes/m.test(state)) {
    verdict = "running";
    imageMissing = false;
  }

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

/**
 * Whether Caddy holds a certificate for exactly this name, which it gets only when the name reaches
 * it. The folder is root's, so the pattern has to be expanded as root.
 */
export const certificateCommand = (domain: string): string => rootSh(`$S sh -c ${quote(
  `for f in /var/lib/draftmesh/caddy/data/caddy/certificates/*/${quote(domain)}/*.crt; do [ -s "$f" ] && echo "certificate=yes" && break; done; exit 0`,
)}`);
export const holdsCertificate = (stdout: string): boolean => /^certificate=yes\s*$/m.test(stdout);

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
