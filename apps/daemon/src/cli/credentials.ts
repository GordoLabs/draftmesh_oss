// ---------------------------------------------------------------------------
// #1407: the credential `draftmesh login` stores, and how every other command
// reads it.
//
// One file, `$DRAFTMESH_STATE_DIR/credentials.json` (default
// `~/.draftmesh/credentials.json`), holding one personal API token and the
// origin it was minted for. Only `login` creates the directory; a read never
// creates anything, so a container with no DraftMesh state stays that way.
//
// The file is a bearer credential with no other protection, so it is written
// 0600 through a fresh temp file and a rename, and a read refuses (with a
// warning, as if there were no file) one that is a symlink, belongs to
// another user, or is readable by the group or others. The token must look
// like a personal API token; anything else is ignored rather than sent.
//
// Node built-ins only: dispatch.ts loads this on every document command, and
// the entry stays light (#998).
// ---------------------------------------------------------------------------

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

export const STATE_DIR_ENV = "DRAFTMESH_STATE_DIR";
export const CREDENTIALS_FILE = "credentials.json";

/** What the file holds (version 1). */
export interface CredentialsFile {
  version: 1;
  origin: string;
  token: string;
  id: string;
  label: string;
  capability: string;
  expiresAt: string;
}

const PAT_SHAPE = /^dm_pat_\S+$/;

export function credentialsPath(env: NodeJS.ProcessEnv): string {
  const fromEnv = env[STATE_DIR_ENV];
  const dir = fromEnv !== undefined && fromEnv.trim() !== "" ? fromEnv : path.join(os.homedir(), ".draftmesh");
  return path.join(dir, CREDENTIALS_FILE);
}

function currentUid(): number {
  try {
    return os.userInfo().uid;
  } catch {
    return -1;
  }
}

function parseCredentials(raw: string): CredentialsFile | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const v = parsed as Record<string, unknown>;
  const str = (key: string): string | null => (typeof v[key] === "string" ? (v[key] as string) : null);
  const origin = str("origin");
  const token = str("token");
  if (v["version"] !== 1 || origin === null || token === null || !PAT_SHAPE.test(token)) return null;
  return {
    version: 1,
    origin,
    token,
    id: str("id") ?? "",
    label: str("label") ?? "",
    capability: str("capability") ?? "",
    expiresAt: str("expiresAt") ?? "",
  };
}

export type CredentialsRead =
  | { kind: "none" }
  | { kind: "ok"; credentials: CredentialsFile }
  /** A file is there but is not used; `message` says why (never the token). */
  | { kind: "refused"; message: string };

/**
 * Read the stored credential. Never creates a file or directory, and never
 * throws: a missing file is `none`, an unsafe or malformed one `refused`.
 */
export async function readStoredCredentials(filePath: string): Promise<CredentialsRead> {
  let stat;
  try {
    stat = await fs.lstat(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "none" };
    return { kind: "refused", message: `could not read ${filePath} (${code ?? "error"})` };
  }
  if (stat.isSymbolicLink()) return { kind: "refused", message: `${filePath} is a symbolic link; refusing to read a credential through it` };
  if (!stat.isFile()) return { kind: "refused", message: `${filePath} is not a regular file` };
  const uid = currentUid();
  if (process.platform !== "win32" && uid !== -1) {
    if (stat.uid !== uid) return { kind: "refused", message: `${filePath} belongs to another user` };
    if ((stat.mode & 0o077) !== 0) {
      return { kind: "refused", message: `${filePath} is readable by other users; run \`chmod 600 ${filePath}\` or \`draftmesh login\` again` };
    }
  }
  let raw: string;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (error) {
    return { kind: "refused", message: `could not read ${filePath} (${(error as NodeJS.ErrnoException).code ?? "error"})` };
  }
  const credentials = parseCredentials(raw);
  if (credentials === null) return { kind: "refused", message: `${filePath} is not a DraftMesh login credential` };
  return { kind: "ok", credentials };
}

/**
 * The stored credential for `selectHostedMode`, or null. A refused file is
 * reported through `warn` once and then treated as absent.
 */
export async function loadStoredCredential(
  env: NodeJS.ProcessEnv,
  warn: (message: string) => void
): Promise<{ origin: string; token: string } | null> {
  const read = await readStoredCredentials(credentialsPath(env));
  if (read.kind === "refused") {
    warn(`draftmesh: ignoring the stored login: ${read.message}.`);
    return null;
  }
  return read.kind === "ok" ? { origin: read.credentials.origin, token: read.credentials.token } : null;
}

/**
 * Store `credentials` atomically: the directory 0700 (created if missing),
 * a fresh `credentials.json.tmp-<pid>` opened exclusively at 0600, then a
 * rename over the old file. A symlink at the final path is replaced, never
 * followed (rename replaces the link itself).
 */
export async function writeStoredCredentials(filePath: string, credentials: CredentialsFile): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp-${process.pid}`;
  await fs.rm(tmp, { force: true });
  const handle = await fs.open(tmp, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(credentials, null, 2)}\n`, "utf8");
    await handle.sync().catch(() => undefined);
  } finally {
    await handle.close();
  }
  try {
    await fs.rename(tmp, filePath);
  } catch (error) {
    await fs.rm(tmp, { force: true });
    throw error;
  }
}

/** Remove the stored credential; true when there was one. */
export async function removeStoredCredentials(filePath: string): Promise<boolean> {
  try {
    await fs.unlink(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
