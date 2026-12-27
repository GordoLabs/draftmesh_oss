// Who did what on a Deployer server: one JSON line each, in a file that only grows and on standard
// output, where a log collector finds it. Never the arguments of a call, which hold credentials.
import { appendFileSync, closeSync, existsSync, fstatSync, openSync, readSync } from "node:fs";
import type { Activity } from "../shared/server-contract";

const SHOWN = 200;
/** Enough for SHOWN lines. */
const TAIL_BYTES = 256 * 1024;

export interface ActivityLog {
  add(entry: Omit<Activity, "at">): void;
  /** Newest first. */
  latest(): Activity[];
}

/** `whole`: the last line is not cut off. */
function tail(path: string): { recent: Activity[]; whole: boolean } {
  if (!existsSync(path)) return { recent: [], whole: true };
  const file = openSync(path, "r");
  try {
    const { size } = fstatSync(file);
    const buffer = Buffer.alloc(Math.min(size, TAIL_BYTES));
    readSync(file, buffer, 0, buffer.length, size - buffer.length);
    const text = buffer.toString("utf8");
    const recent = text.split("\n").flatMap((line) => {
      try {
        const entry = JSON.parse(line) as Activity;
        return typeof entry.at === "string" && typeof entry.action === "string" ? [entry] : [];
      } catch {
        return []; // Empty, cut off by the tail, or by a full disk.
      }
    }).slice(-SHOWN);
    return { recent, whole: text === "" || text.endsWith("\n") };
  } finally {
    closeSync(file);
  }
}

export function createActivityLog(path: string, log: (line: string) => void, now: () => Date): ActivityLog {
  const { recent, whole } = tail(path);
  let before = whole ? "" : "\n";
  return {
    add(entry) {
      const full: Activity = { at: now().toISOString(), ...entry };
      recent.push(full);
      if (recent.length > SHOWN) recent.shift();
      const line = JSON.stringify(full);
      log(`activity ${line}`);
      try {
        appendFileSync(path, `${before}${line}\n`, { mode: 0o600 });
        before = "";
      } catch {
        log("The activity could not be written to its file. Check that the disk is not full.");
      }
    },
    latest: () => [...recent].reverse(),
  };
}
