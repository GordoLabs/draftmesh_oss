// The storage fact on a workspace row: which store keeps this workspace's
// versions, whether it survives a restart, and a label safe to show.
//
// `GET /v1/workspaces` rows may carry
//   storage?: { kind: "temp"|"file"|"s3"|"github"|"postgres"; durable: boolean; label: string }
// `label` is the store's masked URL — never a credential, a query, an absolute
// path or a user name. `durable === false` means the temp store: what is saved
// there is gone when the server stops.
//
// The parse is STRICT and never fatal: anything that is not exactly that shape
// reads as "no fact", and the row it rode on is kept. `parseWorkspaceList`
// attaches the parsed fact after it builds each row; `storageFactOf` reads it
// back whether or not the contracts type declares the field.

export type StoreKind = "temp" | "file" | "s3" | "github" | "postgres";

export interface WorkspaceStorageFact {
  kind: StoreKind;
  durable: boolean;
  label: string;
}

const STORE_KINDS: ReadonlySet<string> = new Set<StoreKind>(["temp", "file", "s3", "github", "postgres"]);

function isStoreKind(value: unknown): value is StoreKind {
  return typeof value === "string" && STORE_KINDS.has(value);
}

/** Strict: an object with kind ∈ StoreKind, durable boolean, label a non-empty string; else undefined. */
export function parseStorageFact(raw: unknown): WorkspaceStorageFact | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const kind = rec["kind"];
  const durable = rec["durable"];
  const label = rec["label"];
  if (!isStoreKind(kind)) return undefined;
  if (typeof durable !== "boolean") return undefined;
  if (typeof label !== "string" || label === "") return undefined;
  // A fresh object: extra keys on the wire never ride along.
  return { kind, durable, label };
}

/** Reads (summary as {storage?: unknown}).storage through parseStorageFact. Works whether or not contracts declares `storage`. */
export function storageFactOf(summary: object | null | undefined): WorkspaceStorageFact | undefined {
  if (summary === null || summary === undefined) return undefined;
  return parseStorageFact((summary as { storage?: unknown }).storage);
}
