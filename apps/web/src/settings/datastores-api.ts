import type { DaemonRequest } from "../connection/connection-store";
import type { StoreKind } from "../workspaces/storage-fact";
import { instanceCall, type InstanceResult, type RequestInitOf } from "./instance-errors";

/**
 * The named-datastore calls of `/v1/instance/datastores`. A datastore is a
 * store an owner saved under a name in Settings → Storage; creating a
 * workspace can pick one. The store URL goes up once, on create, and is never
 * sent back: an entry carries only the server's masked `label`.
 */
export type DatastoreJson = {
  id: string;
  name: string;
  kind: StoreKind;
  durable: boolean;
  /** The server's masked location label: never a credential. */
  label: string;
  /** True only for the built-in default (id "default"). */
  builtin: boolean;
  /** Epoch ms; null for the built-in default. */
  createdAt: number | null;
};

export type DatastoreList = {
  datastores: DatastoreJson[];
  /** The operator switch: false means datastores can't be added or removed here. */
  manageable: boolean;
};

/** The built-in default's id: never removable, and never sent on workspace create. */
export const DEFAULT_DATASTORE_ID = "default";

const STORE_KINDS: ReadonlySet<string> = new Set<StoreKind>(["temp", "file", "s3", "github", "postgres"]);

function record(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/** Strict: anything that is not exactly the contract shape is null (and dropped from a list). */
export function parseDatastore(v: unknown): DatastoreJson | null {
  const r = record(v);
  if (r === null) return null;
  const { id, name, kind, durable, label, builtin, createdAt } = r;
  if (typeof id !== "string" || id === "") return null;
  if (typeof name !== "string") return null;
  if (typeof kind !== "string" || !STORE_KINDS.has(kind)) return null;
  if (typeof durable !== "boolean") return null;
  if (typeof label !== "string") return null;
  if (typeof builtin !== "boolean") return null;
  if (createdAt !== null && !(typeof createdAt === "number" && Number.isFinite(createdAt))) return null;
  // A fresh object: extra keys on the wire never ride along.
  return { id, name, kind: kind as StoreKind, durable, label, builtin, createdAt };
}

/** The built-in default first, then the added ones by createdAt (ties by id): never the wire's order. */
export function sortDatastores(list: readonly DatastoreJson[]): DatastoreJson[] {
  return [...list].sort((a, b) => {
    if (a.builtin !== b.builtin) return a.builtin ? -1 : 1;
    const at = a.createdAt ?? 0;
    const bt = b.createdAt ?? 0;
    if (at !== bt) return at - bt;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

export function parseDatastoreList(body: unknown): DatastoreList | null {
  const r = record(body);
  const raw = r?.["datastores"];
  if (r === null || !Array.isArray(raw)) return null;
  const out: DatastoreJson[] = [];
  for (const v of raw) {
    const parsed = parseDatastore(v);
    if (parsed !== null) out.push(parsed);
  }
  // Anything but an explicit `true` reads as not manageable: fail closed.
  return { datastores: sortDatastores(out), manageable: r["manageable"] === true };
}

function jsonInit(method: string, body: unknown): RequestInitOf {
  return { method, body: JSON.stringify(body), headers: { "Content-Type": "application/json" } };
}

const DATASTORES = "/v1/instance/datastores";

export function listDatastores(request: DaemonRequest): Promise<InstanceResult<DatastoreList>> {
  return instanceCall(request, DATASTORES, undefined, "Loading datastores", parseDatastoreList);
}

/** `store` is the store URL; it may hold a credential, so it is never logged or echoed. */
export function createDatastore(
  request: DaemonRequest,
  body: { name: string; store: string },
): Promise<InstanceResult<DatastoreJson>> {
  return instanceCall(request, DATASTORES, jsonInit("POST", { name: body.name, store: body.store }), "Adding the datastore", (b) =>
    parseDatastore(record(b)?.["datastore"]),
  );
}

export function removeDatastore(request: DaemonRequest, id: string): Promise<InstanceResult<true>> {
  return instanceCall(request, `${DATASTORES}/${encodeURIComponent(id)}`, { method: "DELETE" }, "Removing the datastore", (b) =>
    record(b)?.["ok"] === true ? true : null,
  );
}
