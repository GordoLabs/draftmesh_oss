// Google Drive reference documents (issue #143): the payload inside a
// `.gdoc` / `.gsheet` / `.gslides` file. The on-disk shape is a superset of
// what Google Drive for Desktop writes (`{url, doc_id, email}`), with every
// DraftMesh-added field namespaced under a single `draftmesh` key so a file
// we enrich still opens in Drive for Desktop and a bare Drive-written file is
// fully valid to us.
//
// Reading is TOLERANT (files-on-disk-is-truth: a corrupt reference still
// lists, opens and syncs); only DraftMesh-side SAVES are gated, via
// `validateGoogleReferenceForSave` wired into the format registry in
// `paths.ts`. That file imports THIS one — nothing here may import from
// `paths.ts`, or the module graph cycles.

/** DraftMesh-fetched enrichment, stored under the file's `draftmesh` key. */
export interface GoogleReferenceMetadata {
  title?: string;
  mimeType?: string;
  modifiedTime?: string;
  owners?: string[];
  fetchedAt?: string;
}

/** The parsed reference: raw Drive pointer fields plus optional enrichment. */
export interface GoogleReference {
  url?: string;
  docId?: string;
  email?: string;
  metadata?: GoogleReferenceMetadata;
}

export type ParsedGoogleReference =
  | { ok: true; ref: GoogleReference }
  | { ok: false; reason: string };

/**
 * Hosts a reference URL may deep-link to. Exact hostnames, no subdomain
 * family — the same exact-set, no-alias stance the extension registry takes.
 */
const GOOGLE_REFERENCE_HOSTS = new Set([
  "docs.google.com",
  "drive.google.com",
  "sheets.google.com",
  "slides.google.com",
]);

/** Well-formed https URL on one of the Google document/Drive hosts. */
function isGoogleReferenceUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return parsed.protocol === "https:" && GOOGLE_REFERENCE_HOSTS.has(parsed.hostname);
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readMetadata(value: unknown): GoogleReferenceMetadata | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const metadata: GoogleReferenceMetadata = {};
  const title = asNonEmptyString(raw["title"]);
  const mimeType = asNonEmptyString(raw["mimeType"]);
  const modifiedTime = asNonEmptyString(raw["modifiedTime"]);
  const fetchedAt = asNonEmptyString(raw["fetchedAt"]);
  if (title !== undefined) metadata.title = title;
  if (mimeType !== undefined) metadata.mimeType = mimeType;
  if (modifiedTime !== undefined) metadata.modifiedTime = modifiedTime;
  if (Array.isArray(raw["owners"])) {
    metadata.owners = raw["owners"].filter((o): o is string => typeof o === "string");
  }
  if (fetchedAt !== undefined) metadata.fetchedAt = fetchedAt;
  return Object.keys(metadata).length > 0 ? metadata : undefined;
}

/**
 * Tolerant parse of a reference file's content. `ok` for any JSON object with
 * a usable pointer — a `doc_id`, or a well-formed https URL on a Google host —
 * so a bare Drive-for-Desktop file (`{url, doc_id, email}`) is fully valid and
 * unknown keys are ignored. Field values of the wrong type are dropped, not
 * fatal; a URL outside the Google host set is dropped too (never deep-link a
 * user off to an arbitrary host), which leaves such a file valid only if it
 * also carries a `doc_id`.
 */
export function parseGoogleReference(content: string): ParsedGoogleReference {
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    return { ok: false, reason: "content is not valid JSON" };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, reason: "content is not a JSON object" };
  }

  const raw = value as Record<string, unknown>;
  const rawUrl = asNonEmptyString(raw["url"]);
  const ref: GoogleReference = {};
  if (rawUrl !== undefined && isGoogleReferenceUrl(rawUrl)) ref.url = rawUrl;
  const docId = asNonEmptyString(raw["doc_id"]);
  if (docId !== undefined) ref.docId = docId;
  const email = asNonEmptyString(raw["email"]);
  if (email !== undefined) ref.email = email;
  const metadata = readMetadata(raw["draftmesh"]);
  if (metadata !== undefined) ref.metadata = metadata;

  if (ref.docId === undefined && ref.url === undefined) {
    return {
      ok: false,
      reason: "no usable pointer: needs a doc_id or an https Google Docs/Drive url",
    };
  }
  return { ok: true, ref };
}

/**
 * Writes the raw superset shape (`url` / `doc_id` / `email` / `draftmesh`) in
 * stable key order with a trailing newline, so re-serializing an unchanged
 * reference is byte-identical and diff3 sees minimal churn.
 *
 * CONSTRUCTION ONLY — never a rewrite of an externally-authored file:
 * `parseGoogleReference` drops keys outside the known set (Drive's own
 * `resource_key` among them), so a parse → serialize round-trip of a
 * Drive-for-Desktop file would silently strip Drive's fields. A flow that
 * enriches an existing file in place must splice into the original bytes
 * (or first grow a carried-extras seam here), not round-trip through this.
 */
export function serializeGoogleReference(ref: GoogleReference): string {
  const out: Record<string, unknown> = {};
  if (ref.url !== undefined) out["url"] = ref.url;
  if (ref.docId !== undefined) out["doc_id"] = ref.docId;
  if (ref.email !== undefined) out["email"] = ref.email;
  if (ref.metadata !== undefined) {
    const m = ref.metadata;
    const draftmesh: Record<string, unknown> = {};
    if (m.title !== undefined) draftmesh["title"] = m.title;
    if (m.mimeType !== undefined) draftmesh["mimeType"] = m.mimeType;
    if (m.modifiedTime !== undefined) draftmesh["modifiedTime"] = m.modifiedTime;
    if (m.owners !== undefined) draftmesh["owners"] = m.owners;
    if (m.fetchedAt !== undefined) draftmesh["fetchedAt"] = m.fetchedAt;
    if (Object.keys(draftmesh).length > 0) out["draftmesh"] = draftmesh;
  }
  return `${JSON.stringify(out, null, 2)}\n`;
}

/**
 * Save-time gate for reference files, registered on the `gref` row in
 * `paths.ts`. Same posture as JSON's gate: applied to DraftMesh-side saves
 * only, never on read/list/sync. The return shape is structurally
 * `SaveContentValidation` (declared in `paths.ts`, which this module must not
 * import — see header).
 */
export function validateGoogleReferenceForSave(
  content: string
): { ok: true } | { ok: false; code: "invalid_reference"; detail: string } {
  const parsed = parseGoogleReference(content);
  if (parsed.ok) return { ok: true };
  return { ok: false, code: "invalid_reference", detail: parsed.reason };
}

/**
 * The deep link a surface opens for a reference: the stored URL when there is
 * one, else the Drive open-by-id form, else null (parse tolerance means a
 * reference read from disk can lack both).
 */
export function googleReferenceHref(ref: GoogleReference): string | null {
  if (ref.url !== undefined) return ref.url;
  if (ref.docId !== undefined) {
    return `https://drive.google.com/open?id=${encodeURIComponent(ref.docId)}`;
  }
  return null;
}

/** Coarse Google document kind for icons/labels, from the Drive mimeType. */
export function googleTypeForMime(mime: string | undefined): "doc" | "sheet" | "slides" | "unknown" {
  switch (mime) {
    case "application/vnd.google-apps.document":
      return "doc";
    case "application/vnd.google-apps.spreadsheet":
      return "sheet";
    case "application/vnd.google-apps.presentation":
      return "slides";
    default:
      return "unknown";
  }
}

/**
 * The Google document kind a REFERENCE points at, from two independent tells
 * (issues #147 + #149, unified). Either tell can be absent, which is why one
 * alone is not enough:
 *
 *  - the enrichment `mimeType`, which only exists once the connector has
 *    fetched metadata for the file, and
 *  - the URL path Drive/Docs writes into the pointer
 *    (`docs.google.com/document|spreadsheets|presentation/d/<id>`, plus the
 *    `slides.google.com` alias the host allowlist already accepts).
 *
 * The doc id alone says NOTHING — Drive ids are opaque and untyped — so a
 * reference with neither tell is `"unknown"`, and callers decide what to do
 * with that. (The snapshot service treats `unknown` as a Doc: `files.export`
 * to markdown is the one export that might work on an untyped pointer, and a
 * wrong guess degrades to "no snapshot", never to an error.)
 *
 * The mime wins when present: it is Drive's own answer, where the URL is
 * whatever was pasted into the file.
 */
export function googleReferenceKind(
  ref: GoogleReference
): "doc" | "sheet" | "slides" | "unknown" {
  const byMime = googleTypeForMime(ref.metadata?.mimeType);
  if (byMime !== "unknown") return byMime;
  if (ref.url === undefined) return "unknown";
  let parsed: URL;
  try {
    parsed = new URL(ref.url);
  } catch {
    return "unknown";
  }
  if (parsed.hostname === "slides.google.com") return "slides";
  if (parsed.pathname.startsWith("/presentation/")) return "slides";
  if (parsed.hostname === "sheets.google.com") return "sheet";
  if (parsed.pathname.startsWith("/spreadsheets/")) return "sheet";
  if (parsed.hostname === "docs.google.com" && parsed.pathname.startsWith("/document/")) {
    return "doc";
  }
  return "unknown";
}

/**
 * Render caps for a SHEETS snapshot on the wire (issue #148), declared here
 * because BOTH ends need them: the daemon parses Drive's `.xlsx` export at
 * these bounds, and the browser has to name `maxRows` in the one message that
 * says a sheet's content starts below the cap. Two copies of that number would
 * eventually disagree, and the surface would state a cap the daemon never
 * applied.
 *
 * Tighter than the local `.xlsx` preview's own caps on purpose: a parsed
 * workbook crossing HTTP as JSON can be much larger than the container it came
 * from, and the whole workbook is one deep link away in Google.
 */
export const GOOGLE_SHEETS_SNAPSHOT_CAPS = {
  maxRows: 200,
  maxCols: 40,
  maxSheets: 20,
  maxChars: 300_000,
} as const;

/**
 * Whether a reference points at a Google Slides DECK (issue #149) — the
 * `googleReferenceKind` question the Slides arm asks, kept as its own name
 * because that is how the extractor and the google-ref route read.
 */
export function isGoogleSlidesReference(ref: GoogleReference): boolean {
  return googleReferenceKind(ref) === "slides";
}
