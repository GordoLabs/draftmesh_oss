import { isSafeRelativePath } from "./paths.js";

export const SYNC_CLAIMS_HEADER_MAX_BYTES = 4_096;
export const SYNC_CLAIMS_MAX_PATHS = 512;

export interface SyncClaimAct {
  t: "accept" | "reject";
  m: string;
}

export interface SyncPathClaim {
  k: "agent" | "disk" | "user" | "guest";
  n?: string;
  id?: string;
  act?: SyncClaimAct;
}

export interface SyncClaims {
  v: 1;
  paths: Record<string, SyncPathClaim>;
}

const ENVELOPE_KEYS = new Set(["v", "paths"]);
const CLAIM_KEYS = new Set(["k", "n", "id", "act"]);
const ACT_KEYS = new Set(["t", "m"]);
const CLAIM_KINDS = new Set(["agent", "disk", "user", "guest"]);
const ACT_TYPES = new Set(["accept", "reject"]);
const AGENT_ID = /^[A-Za-z0-9._:-]{1,80}$/;
const MARKER_ID = /^[A-Za-z0-9._:-]{1,512}$/;
const CONTROL_AND_BIDI = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const TRAILER_PREFIX = "DraftMesh-Push-Claims: ";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOnlyKeys(value: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(value).every((key) => allowed.has(key));
}

function setOwn<T>(record: Record<string, T>, key: string, value: T): void {
  // Document paths may legally be named "__proto__". Bracket assignment on
  // a normal object invokes Object.prototype's legacy setter and loses that
  // path, so define the data property explicitly.
  Object.defineProperty(record, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function sanitizeAgentName(value: string): string {
  return value.replace(CONTROL_AND_BIDI, "").trim();
}

function normalizeAct(raw: unknown): SyncClaimAct | null {
  if (!isPlainObject(raw) || !hasOnlyKeys(raw, ACT_KEYS)) return null;
  if (typeof raw["t"] !== "string" || !ACT_TYPES.has(raw["t"])) return null;
  if (typeof raw["m"] !== "string" || !MARKER_ID.test(raw["m"])) return null;
  return { t: raw["t"] as SyncClaimAct["t"], m: raw["m"] };
}

function normalizeClaim(raw: unknown): SyncPathClaim | null {
  if (!isPlainObject(raw) || !hasOnlyKeys(raw, CLAIM_KEYS)) return null;
  if (typeof raw["k"] !== "string" || !CLAIM_KINDS.has(raw["k"])) return null;
  const kind = raw["k"] as SyncPathClaim["k"];
  if (kind !== "agent" && (raw["n"] !== undefined || raw["id"] !== undefined)) return null;

  let name: string | undefined;
  if (raw["n"] !== undefined) {
    if (typeof raw["n"] !== "string") return null;
    name = sanitizeAgentName(raw["n"]);
    if (name.length < 1 || name.length > 80) return null;
  }

  let id: string | undefined;
  if (raw["id"] !== undefined) {
    if (typeof raw["id"] !== "string" || !AGENT_ID.test(raw["id"])) return null;
    id = raw["id"];
  }

  let act: SyncClaimAct | undefined;
  if (raw["act"] !== undefined) {
    const normalized = normalizeAct(raw["act"]);
    if (normalized === null) return null;
    act = normalized;
  }

  return {
    k: kind,
    ...(name !== undefined ? { n: name } : {}),
    ...(id !== undefined ? { id } : {}),
    ...(act !== undefined ? { act } : {}),
  };
}

function normalizeClaims(raw: unknown): SyncClaims | null {
  if (!isPlainObject(raw) || !hasOnlyKeys(raw, ENVELOPE_KEYS) || raw["v"] !== 1) return null;
  const rawPaths = raw["paths"];
  if (!isPlainObject(rawPaths)) return null;
  const entries = Object.entries(rawPaths);
  if (entries.length < 1 || entries.length > SYNC_CLAIMS_MAX_PATHS) return null;

  const paths: Record<string, SyncPathClaim> = {};
  for (const [path, rawClaim] of entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (!isSafeRelativePath(path)) return null;
    const claim = normalizeClaim(rawClaim);
    if (claim === null) return null;
    setOwn(paths, path, claim);
  }
  return { v: 1, paths };
}

function base64urlEncode(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64urlDecode(value: string): string | null {
  if (!BASE64URL.test(value)) return null;
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return base64urlEncode(decoded) === value ? decoded : null;
  } catch {
    return null;
  }
}

function canonicalJson(claims: SyncClaims): string {
  const paths: Record<string, SyncPathClaim> = {};
  for (const path of Object.keys(claims.paths).sort()) {
    const claim = claims.paths[path]!;
    setOwn(paths, path, {
      k: claim.k,
      ...(claim.n !== undefined ? { n: claim.n } : {}),
      ...(claim.id !== undefined ? { id: claim.id } : {}),
      ...(claim.act !== undefined ? { act: { t: claim.act.t, m: claim.act.m } } : {}),
    });
  }
  return JSON.stringify({ v: 1, paths });
}

/** Encode validated claims for a push-claims trailer value; null means omit. */
export function encodeSyncClaims(claims: SyncClaims): string | null {
  const normalized = normalizeClaims(claims);
  if (normalized === null) return null;
  const encoded = `v1.${base64urlEncode(canonicalJson(normalized))}`;
  return new TextEncoder().encode(encoded).length <= SYNC_CLAIMS_HEADER_MAX_BYTES ? encoded : null;
}

/** Decode and strictly validate one claims header/trailer value. */
export function decodeSyncClaims(value: string): SyncClaims | null {
  if (new TextEncoder().encode(value).length > SYNC_CLAIMS_HEADER_MAX_BYTES || !value.startsWith("v1.")) {
    return null;
  }
  const json = base64urlDecode(value.slice(3));
  if (json === null) return null;
  try {
    return normalizeClaims(JSON.parse(json) as unknown);
  } catch {
    return null;
  }
}

/** Compose the exact git-message trailer; null means there are no valid claims. */
export function pushClaimsTrailer(claims: SyncClaims): string | null {
  const encoded = encodeSyncClaims(claims);
  return encoded === null ? null : `${TRAILER_PREFIX}${encoded}`;
}

/** Read a single exact trailer from a server-composed commit message. */
export function pushClaimsFromMessage(message: string | null | undefined): SyncClaims | null {
  if (typeof message !== "string") return null;
  const values = message
    .split(/\r?\n/)
    .filter((line) => line.startsWith(TRAILER_PREFIX))
    .map((line) => line.slice(TRAILER_PREFIX.length));
  return values.length === 1 ? decodeSyncClaims(values[0]!) : null;
}
