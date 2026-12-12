import type { DocResult, DocStore, SaveDocBody } from "./doc-store.js";
import { MARKER_PRESERVATION_CONFLICT } from "./marker-refusal-details.js";
import { planWholeSaveMarkerPreservation } from "./section-write.js";

export { MARKER_PRESERVATION_CONFLICT };

/**
 * Check a guarded whole-document save before the store's ordinary CAS write.
 * If another writer changes the document after this read, `save`'s existing
 * baseVersionId check rejects the write, so this check cannot race past a
 * marker change.
 */
export async function checkWholeSaveMarkerPreservation(
  store: Pick<DocStore, "read" | "readVersion">,
  path: string,
  body: SaveDocBody
): Promise<DocResult<null>> {
  if (body.preserveMarkers !== true) return { ok: true, value: null };
  if (body.content === undefined || body.contentBase64 !== undefined) {
    return { ok: false, error: { code: "bad_request", detail: "preserveMarkers applies only to whole text saves." } };
  }

  const current = await store.read(path);
  if (!current.ok) {
    // Let the store preserve its normal create/not-found and permission
    // behavior. The guard has nothing to compare for a new document.
    return current.error.code === "not_found" ? { ok: true, value: null } : current;
  }
  if (current.value.encoding !== "text") {
    return { ok: false, error: { code: "bad_request", detail: "preserveMarkers applies only to text documents." } };
  }
  const preservation = planWholeSaveMarkerPreservation(current.value.content, body.content);
  // Workspace versions also advance for unrelated documents. The store
  // permits such an old base when this document itself is unchanged; preserve
  // that behavior while ensuring real same-document staleness remains owned
  // by the normal save conflict path.
  if (current.value.versionId !== body.baseVersionId) {
    const prior = await store.readVersion(path, body.baseVersionId);
    if (!prior.ok) return prior;
    if (prior.value.encoding !== "text" || prior.value.content !== current.value.content) {
      // Do not defer a known stale or uninspectable base to the later save:
      // the target document could return to these bytes (ABA), allowing a
      // per-document CAS to accept a base that was stale at this check.
      return { ok: false, error: { code: "precondition_failed" } };
    }
  }
  if (!preservation.ok) {
    // #1244: not `precondition_failed`, which told the caller the document
    // had changed and to re-read: nothing had, so the same content came back
    // and was refused the same way, forever. The content is what a rule
    // refuses, which is `unprocessable` (fix_request); `detail` keeps the
    // machine-readable `marker_preservation_conflict:` prefix it always had.
    const missing = preservation.missing ?? [];
    const shown = missing.slice(0, 5).join(", ") + (missing.length > 5 ? ` and ${missing.length - 5} more` : "");
    const cause = missing.length === 0
      ? "This save could not be checked marker by marker: the document or your content has an unreadable or duplicated marker envelope."
      : `This save would remove or change ${missing.length === 1 ? "marker" : "markers"} ${shown}.`;
    return {
      ok: false,
      error: {
        code: "unprocessable",
        detail: `${MARKER_PRESERVATION_CONFLICT}: ${cause} Keep each existing marker envelope byte-for-byte, or omit preserveMarkers.`,
      },
    };
  }
  return { ok: true, value: null };
}
