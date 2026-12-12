// The "Add datastore" form, as pure data: which kinds it offers, the fields
// each kind asks for, and the store URL a filled-in form becomes. The syntax
// is the server's (`parseStoreUrl` in apps/daemon/src/oss/store-url.ts); this
// file only assembles it. The only checks here are that a required field is not
// empty and that a path field holds no "#" or "?": the server is the authority on everything else, and its refusal is
// shown as it words it.

export type DatastoreFormKind = "file" | "s3" | "github" | "postgres" | "temp";

export type DatastoreForm =
  | { kind: "file"; path: string }
  | { kind: "s3"; bucket: string; prefix: string; region: string; endpoint: string; forcePathStyle: boolean }
  | { kind: "github"; repo: string; directory: string; branch: string }
  | { kind: "postgres"; mode: "connection"; connectionString: string }
  | { kind: "postgres"; mode: "server-env" }
  | { kind: "temp" };

/** The kind select, in the order it lists them. */
export const DATASTORE_FORM_KINDS: ReadonlyArray<{ kind: DatastoreFormKind; label: string }> = [
  { kind: "file", label: "Folder" },
  { kind: "s3", label: "S3-compatible bucket" },
  { kind: "github", label: "GitHub repository" },
  { kind: "postgres", label: "Postgres" },
  { kind: "temp", label: "Temporary (memory)" },
];

export type StoreUrlResult =
  | { ok: true; store: string }
  | { ok: false; missing: string }
  | { ok: false; invalid: string };

/**
 * "#" and "?" end the path part of a store URL, so one typed into a path field would be read as the
 * branch or as options: a different place from the one typed. Refused here, by field label.
 */
function reserved(label: string, value: string): StoreUrlResult | null {
  return /[#?]/.test(value) ? { ok: false, invalid: `${label} cannot contain # or ?.` } : null;
}

/** Leading and trailing slashes off, so "/team/notes/" and "team/notes" build the same URL. */
function trimSlashes(s: string): string {
  return s.trim().replace(/^\/+/, "").replace(/\/+$/, "");
}

/** `?a=1&b=2` from the non-empty pairs, values percent-encoded; "" when none. */
function query(pairs: ReadonlyArray<readonly [string, string]>): string {
  const kept = pairs.filter(([, v]) => v !== "");
  if (kept.length === 0) return "";
  return `?${kept.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&")}`;
}

/** The store URL a filled-in form becomes, or the label of the first required field left empty. */
export function toStoreUrl(form: DatastoreForm): StoreUrlResult {
  switch (form.kind) {
    case "file": {
      const p = form.path.trim();
      if (p === "") return { ok: false, missing: "Folder path" };
      return { ok: true, store: `file:${p}` };
    }
    case "s3": {
      const bucket = form.bucket.trim();
      if (bucket === "") return { ok: false, missing: "Bucket" };
      const prefix = trimSlashes(form.prefix);
      const bad = reserved("Prefix", prefix);
      if (bad !== null) return bad;
      const q = query([
        ["endpoint", form.endpoint.trim()],
        ["region", form.region.trim()],
        ["forcePathStyle", form.forcePathStyle ? "true" : ""],
      ]);
      return { ok: true, store: `s3://${bucket}${prefix !== "" ? `/${prefix}` : ""}${q}` };
    }
    case "github": {
      const repo = trimSlashes(form.repo);
      if (repo === "") return { ok: false, missing: "Repository" };
      const dir = trimSlashes(form.directory);
      const branch = form.branch.trim();
      const bad = reserved("Repository", repo) ?? reserved("Directory", dir) ?? reserved("Branch", branch);
      if (bad !== null) return bad;
      return { ok: true, store: `github:${repo}${dir !== "" ? `/${dir}` : ""}${branch !== "" ? `#${branch}` : ""}` };
    }
    case "postgres": {
      if (form.mode === "server-env") return { ok: true, store: "postgres:" };
      const conn = form.connectionString.trim();
      if (conn === "") return { ok: false, missing: "Connection string" };
      return { ok: true, store: conn };
    }
    case "temp":
      return { ok: true, store: "temp:" };
  }
}
