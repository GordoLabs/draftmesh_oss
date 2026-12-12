// Named datastores (Settings → Storage): the catalog of stores an owner added at run time, beside the
// built-in default (config.defaultStore). Creating a workspace may pick one by id.
//
// Persistence: ONE MetaStore kv row, namespace "instance", key "datastores", value
//   { "v": 1, "datastores": [{ id, name, store, createdBy, createdAt }] }
// No schema change. Every mutation is a compare-and-swap on the row's kv version, retried a bounded
// number of times when another writer got in first; each retry re-reads and re-checks every rule
// (name uniqueness included) against the fresh value.
//
// Invariants:
//  - `store` may hold a credential (a postgres:// password). It never appears in an error message
//    thrown from here: a corrupt row is reported with a fixed message, never the parser's (V8's
//    SyntaxError quotes the input).
//  - A corrupt or unknown-shape row fails CLOSED for writes (DatastoreCatalogError "corrupt", the row
//    is never overwritten) and reads as an empty catalog for readers (list/get), so a bad row can
//    never take down the routes that only look a datastore up.
//  - An id is only ever a lookup key; ids are minted here (`ds-<ulid>`) and never equal "default".

import type { StoreUrl } from "./types.js";
import { ulid } from "ulid";
import { MetaConflictError, type MetaStore } from "@draftmesh/platform/meta/meta-store";

export const DATASTORES_KV_NAMESPACE = "instance";
export const DATASTORES_KV_KEY = "datastores";
/** The id the built-in default datastore answers to (never stored in the catalog). */
export const DEFAULT_DATASTORE_ID = "default";
export const MAX_DATASTORE_NAME = 80;
/** Bounds the kv value (and the Settings list). */
export const MAX_DATASTORES = 100;
const MAX_CAS_ATTEMPTS = 8;

export interface DatastoreRecord {
  id: string;
  name: string;
  /** The store URL as the owner gave it (trimmed). May carry a credential: never serialize it. */
  store: string;
  createdBy: string | null;
  createdAt: number;
}

export type DatastoreCatalogErrorCode = "name_invalid" | "name_taken" | "too_many" | "corrupt" | "busy";

export class DatastoreCatalogError extends Error {
  constructor(
    readonly code: DatastoreCatalogErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "DatastoreCatalogError";
  }
}

export function isDatastoreCatalogError(err: unknown): err is DatastoreCatalogError {
  return err instanceof DatastoreCatalogError;
}

export const DATASTORE_CATALOG_CORRUPT =
  "The saved datastore list in the meta database is unreadable, so it was not changed.";

export interface DatastoreCatalog {
  /** Every added datastore, createdAt ascending (then id). A corrupt row reads as []. */
  list(): Promise<DatastoreRecord[]>;
  /** null for an unknown id, for "default", and when the row is corrupt. */
  get(id: string): Promise<DatastoreRecord | null>;
  /** Throws DatastoreCatalogError: name_invalid / name_taken / too_many / corrupt / busy. */
  create(input: { name: string; store: string; createdBy: string | null }): Promise<DatastoreRecord>;
  /** The removed record, or null when no datastore has that id. Throws corrupt / busy. */
  remove(id: string): Promise<DatastoreRecord | null>;
}

// ---------------------------------------------------------------------------
// Names
// ---------------------------------------------------------------------------

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/** The trimmed name, or a DatastoreCatalogError("name_invalid") naming the rule it broke. */
export function normalizeDatastoreName(raw: unknown): string {
  if (typeof raw !== "string") throw new DatastoreCatalogError("name_invalid", "name must be a string.");
  const name = raw.trim();
  const length = Array.from(name).length;
  if (length === 0 || length > MAX_DATASTORE_NAME) {
    throw new DatastoreCatalogError("name_invalid", `name must be 1 to ${MAX_DATASTORE_NAME} characters.`);
  }
  if (CONTROL_CHARS.test(name)) {
    throw new DatastoreCatalogError("name_invalid", "name may not contain control characters.");
  }
  if (name.toLowerCase() === DEFAULT_DATASTORE_ID) {
    throw new DatastoreCatalogError("name_invalid", `"${name}" is the built-in datastore's name; pick another.`);
  }
  return name;
}

function nameKey(name: string): string {
  return name.toLowerCase();
}

// ---------------------------------------------------------------------------
// The stored value
// ---------------------------------------------------------------------------

function isRecord(v: unknown): v is DatastoreRecord {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const r = v as Record<string, unknown>;
  return (
    typeof r["id"] === "string" &&
    r["id"] !== "" &&
    r["id"] !== DEFAULT_DATASTORE_ID &&
    typeof r["name"] === "string" &&
    typeof r["store"] === "string" &&
    (r["createdBy"] === null || typeof r["createdBy"] === "string") &&
    typeof r["createdAt"] === "number" &&
    Number.isFinite(r["createdAt"])
  );
}

/** Parse the kv value strictly. Throws DatastoreCatalogError("corrupt") with a FIXED message. */
function decode(value: string): DatastoreRecord[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    // Never rethrow or wrap the SyntaxError: its message quotes the value, which holds store URLs.
    throw new DatastoreCatalogError("corrupt", DATASTORE_CATALOG_CORRUPT);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new DatastoreCatalogError("corrupt", DATASTORE_CATALOG_CORRUPT);
  }
  const obj = parsed as Record<string, unknown>;
  const list = obj["datastores"];
  if (obj["v"] !== 1 || !Array.isArray(list) || !list.every(isRecord)) {
    throw new DatastoreCatalogError("corrupt", DATASTORE_CATALOG_CORRUPT);
  }
  // Field by field: an unknown extra field in the row never rides along.
  return list.map((r) => ({ id: r.id, name: r.name, store: r.store, createdBy: r.createdBy, createdAt: r.createdAt }));
}

function encode(records: readonly DatastoreRecord[]): string {
  return JSON.stringify({
    v: 1,
    datastores: records.map((r) => ({ id: r.id, name: r.name, store: r.store, createdBy: r.createdBy, createdAt: r.createdAt })),
  });
}

function sorted(records: DatastoreRecord[]): DatastoreRecord[] {
  return [...records].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

// ---------------------------------------------------------------------------
// The catalog
// ---------------------------------------------------------------------------

export function createDatastoreCatalog(opts: {
  meta: Pick<MetaStore, "kv">;
  now?: () => number;
  /** Operator log; told once per read that a corrupt row was skipped (never the row itself). */
  log?: (line: string) => void;
  /** Test seam: the id minter (default `ds-<ulid>`). */
  newId?: () => string;
}): DatastoreCatalog {
  const kv = opts.meta.kv;
  const now = opts.now ?? Date.now;
  const log = opts.log ?? (() => {});
  const newId = opts.newId ?? (() => `ds-${ulid().toLowerCase()}`);

  /** Reader view: a corrupt row is logged and read as empty. */
  async function readTolerant(): Promise<DatastoreRecord[]> {
    const entry = await kv.get(DATASTORES_KV_NAMESPACE, DATASTORES_KV_KEY);
    if (entry === null) return [];
    try {
      return decode(entry.value);
    } catch (err) {
      if (!isDatastoreCatalogError(err)) throw err;
      log(`Named datastores are unavailable: ${DATASTORE_CATALOG_CORRUPT}`);
      return [];
    }
  }

  /**
   * Read → decide → CAS write, retried on a kv_version conflict. `step` sees the FRESH list on every
   * attempt and returns the next list (or null for "no change") with the result.
   */
  async function mutate<T>(step: (current: DatastoreRecord[]) => { next: DatastoreRecord[] | null; result: T }): Promise<T> {
    for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
      const entry = await kv.get(DATASTORES_KV_NAMESPACE, DATASTORES_KV_KEY);
      const current = entry === null ? [] : decode(entry.value); // corrupt → throws, nothing written
      const { next, result } = step(current);
      if (next === null) return result;
      try {
        await kv.put(DATASTORES_KV_NAMESPACE, DATASTORES_KV_KEY, encode(next), entry === null ? null : entry.version);
        return result;
      } catch (err) {
        if (err instanceof MetaConflictError && err.reason === "kv_version") continue;
        throw err;
      }
    }
    throw new DatastoreCatalogError("busy", "The datastore list changed too often while saving; try again.");
  }

  return {
    async list() {
      return sorted(await readTolerant());
    },

    async get(id) {
      if (id === DEFAULT_DATASTORE_ID) return null;
      return (await readTolerant()).find((r) => r.id === id) ?? null;
    },

    async create(input) {
      const name = normalizeDatastoreName(input.name);
      const store = input.store.trim();
      return mutate((current) => {
        if (current.some((r) => nameKey(r.name) === nameKey(name))) {
          throw new DatastoreCatalogError("name_taken", "A datastore already has that name.");
        }
        if (current.length >= MAX_DATASTORES) {
          throw new DatastoreCatalogError("too_many", `This server already has ${MAX_DATASTORES} datastores; remove one first.`);
        }
        let id = newId();
        while (id === DEFAULT_DATASTORE_ID || current.some((r) => r.id === id)) id = newId();
        const record: DatastoreRecord = { id, name, store, createdBy: input.createdBy, createdAt: now() };
        return { next: [...current, record], result: record };
      });
    },

    async remove(id) {
      if (id === DEFAULT_DATASTORE_ID) return null;
      return mutate((current) => {
        const found = current.find((r) => r.id === id);
        if (found === undefined) return { next: null, result: null };
        return { next: current.filter((r) => r.id !== id), result: found };
      });
    },
  };
}

// ---------------------------------------------------------------------------
// What a datastore added from Settings may name
// ---------------------------------------------------------------------------

/**
 * A store string typed in Settings comes from an owner's web session, not from whoever controls the
 * server's environment, so it may not use the options that hand the server's own secrets to a host or
 * a variable the caller picks, nor the template that places a workspace outside its managed folder.
 * Returns the refusal to show, or null. Call it after the syntax check; `url` is the parsed store.
 *
 *  - github `tokenEnv` reads ANY environment variable and sends it as a bearer token; `apiUrl` picks
 *    the host that receives the token. Both stay config-file only.
 *  - `{id}`: a templated store is used as written, so `file:/srv/{id}/..` would root a workspace on
 *    `/srv` itself instead of its own `.draftmesh/workspaces/<id>` folder.
 *  - an s3 prefix holding "#": the per-workspace folder is inserted before the first "#".
 *  - postgres without a password: the driver would send the server's PGPASSWORD to the named host.
 */
export function settingsStoreRefusal(url: StoreUrl): string | null {
  if (url.scheme === "postgres") {
    // With no password in the URL the driver falls back to the server's own PGPASSWORD / ~/.pgpass and
    // would hand it, in clear text if asked, to whatever host the caller named. Bare `postgres:` is the
    // operator's own DRAFTMESH_POSTGRES_URL and is fine.
    if (url.fromEnv === true) return null;
    let hasPassword = false;
    try {
      const u = new URL(url.url);
      hasPassword = u.password !== "" || (u.searchParams.get("password") ?? "") !== "";
    } catch {
      hasPassword = false;
    }
    return hasPassword
      ? null
      : "A Postgres connection string added here must include its password (postgres://user:password@host/db), or use the server's own DRAFTMESH_POSTGRES_URL.";
  }
  if (url.raw.includes("{") || url.raw.includes("}")) {
    return "A datastore added here cannot use the {id} template; each workspace gets its own managed folder. Set a templated store in draftmesh.config.yml.";
  }
  if (url.scheme === "github" && (url.apiUrl !== undefined || (url.tokenEnv !== undefined && url.tokenEnv !== null))) {
    return "A GitHub datastore added here cannot set apiUrl or tokenEnv: it uses github.com and the server's DRAFTMESH_GITHUB_TOKEN (or GITHUB_TOKEN). Set those options in draftmesh.config.yml.";
  }
  if (url.scheme === "s3" && url.prefix.includes("#")) {
    return "An S3 prefix cannot contain #.";
  }
  return null;
}

/** A StoreUrlError message without the store string it quotes (masking covers only URL-shaped credentials). */
export function unquotedStoreUrlError(message: string): string {
  return message.replace(/^Store URL "[\s\S]*" is not valid/, "That store is not valid");
}
