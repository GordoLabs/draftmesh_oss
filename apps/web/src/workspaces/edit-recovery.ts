import { docFormatForPath } from "@draftmesh/contracts";
// Transient, same-tab recovery of a page-dismissal edit. Never a server write.
const PREFIX = "dm:edit-recovery:";
export const EDIT_RECOVERY_TTL_MS = 30 * 60 * 1000;
const MAX_BYTES = 2 * 1024 * 1024;
let dismissalRecoveryDisabled = false;

export interface EditRecovery {
  principalId: string;
  content: string;
  savedContents: string[];
  /** Plain before/after text for pending suggestions; never replayed as writes. */
  pendingSuggestions?: Array<{ before: string; after: string }>;
  expiresAt: number;
}

export function recoveryDownload(path: string, draft: EditRecovery): { content: string; mime: string; filename: string } {
  const name = path.split("/").pop() ?? "document.md";
  if (draft.pendingSuggestions?.length) return {
    content: JSON.stringify({ document: draft.content, pendingSuggestions: draft.pendingSuggestions }, null, 2),
    mime: "application/json;charset=utf-8", filename: `${name}.pending-suggestions.json`,
  };
  const format = docFormatForPath(path);
  const mime = format === "json" || format === "gref" ? "application/json" : format === "html" ? "text/html" :
    format === "css" ? "text/css" : format === "javascript" ? "text/javascript" : format === "markdown" ? "text/markdown" : "text/plain";
  return { content: draft.content, mime: `${mime};charset=utf-8`, filename: name.replace(/(\.[^.]+)?$/, ".unsaved$1") };
}

export function editRecoveryKey(principalId: string, ws: string, path: string): string {
  return PREFIX + JSON.stringify([principalId, ws, path]);
}

export function clearEditRecovery(disableUntilReload = false): void {
  // Sign-out navigates while the old editor can still receive beforeunload.
  // Its stale principal must not recreate the entries just removed.
  if (disableUntilReload) dismissalRecoveryDisabled = true;
  try {
    for (const key of storageKeys()) {
      if (key.startsWith(PREFIX)) sessionStorage.removeItem(key);
    }
  } catch { /* Storage may be unavailable. */ }
}

export function forgetEditRecovery(key: string): void {
  try { sessionStorage.removeItem(key); } catch { /* Best effort. */ }
}

function storageKeys(): string[] {
  const keys: string[] = [];
  for (let index = 0; index < sessionStorage.length; index += 1) {
    const key = sessionStorage.key(index);
    if (key !== null) keys.push(key);
  }
  return keys;
}

export function rememberEditRecovery(key: string, draft: Omit<EditRecovery, "expiresAt">): boolean {
  if (dismissalRecoveryDisabled) return false;
  try {
    const value = JSON.stringify({ ...draft, expiresAt: Date.now() + EDIT_RECOVERY_TTL_MS });
    if (new TextEncoder().encode(value).byteLength > MAX_BYTES) return false;
    sessionStorage.setItem(key, value);
    return true;
  } catch { return false; }
}

export function readEditRecovery(key: string, principalId: string): EditRecovery | null {
  try {
    for (const other of storageKeys()) {
      if (!other.startsWith(PREFIX)) continue;
      try {
        const value = JSON.parse(sessionStorage.getItem(other) ?? "null") as EditRecovery | null;
        if (!value || value.principalId !== principalId || value.expiresAt <= Date.now()) {
          sessionStorage.removeItem(other);
        }
      } catch { sessionStorage.removeItem(other); }
    }
    const raw: unknown = JSON.parse(sessionStorage.getItem(key) ?? "null");
    if (!raw || typeof raw !== "object") return null;
    const value = raw as Partial<EditRecovery>;
    if (value.principalId !== principalId || typeof value.content !== "string" ||
        !Array.isArray(value.savedContents) || !value.savedContents.every((s) => typeof s === "string") ||
        (value.pendingSuggestions !== undefined && (!Array.isArray(value.pendingSuggestions) ||
          !value.pendingSuggestions.every((s) => s !== null && typeof s === "object" &&
            typeof s.before === "string" && typeof s.after === "string"))) ||
        typeof value.expiresAt !== "number" || value.expiresAt <= Date.now()) {
      forgetEditRecovery(key);
      return null;
    }
    return value as EditRecovery;
  } catch { forgetEditRecovery(key); return null; }
}
