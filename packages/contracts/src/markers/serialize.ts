import type { Annotation, MarkerReply, PrincipalRef } from "./types.js";
import type { SerializeResult } from "./types.js";

// ---------------------------------------------------------------------------
// Serialize an Annotation to a canonical <!-- @draftmesh{…} --> HTML comment.
// Never writes legacy or md-redline forms.
// ---------------------------------------------------------------------------

function serializePrincipalRef(ref: PrincipalRef): Record<string, unknown> {
  const obj: Record<string, unknown> = { name: ref.name };
  if (ref.principalId !== undefined) obj["principalId"] = ref.principalId;
  if (ref.principalKind !== undefined) obj["principalKind"] = ref.principalKind;
  if (ref.groupId !== undefined) obj["groupId"] = ref.groupId;
  return obj;
}

function buildEnvelopeObject(a: Annotation): Record<string, unknown> {
  const obj: Record<string, unknown> = {};

  // Required fields always included
  obj["type"] = a.type;
  obj["id"] = a.id;

  // Optional envelope fields — omit if undefined/null (author null is kept to
  // represent explicit "no author" hint, matching the round-trip contract)
  obj["author"] = a.author; // null is a valid value indicating no author hint
  if (a.principalId !== undefined) obj["principalId"] = a.principalId;
  if (a.principalKind !== undefined) obj["principalKind"] = a.principalKind;
  // Phase 4: emitted only when present, so a legacy marker stays byte-identical.
  if (a.onBehalfOf !== undefined) obj["onBehalfOf"] = serializePrincipalRef(a.onBehalfOf);
  if (a.timestamp !== undefined) obj["timestamp"] = a.timestamp;
  if (a.anchor !== undefined) obj["anchor"] = a.anchor;

  obj["status"] = a.status;

  // Include replies only when non-empty
  if (a.replies.length > 0) {
    obj["replies"] = a.replies.map(serializeReply);
  }

  if (a.mentions !== undefined && a.mentions.length > 0) {
    obj["mentions"] = a.mentions.map(serializePrincipalRef);
  }
  if (a.assignedTo !== undefined) {
    obj["assignedTo"] = serializePrincipalRef(a.assignedTo);
  }
  if (a.requires !== undefined) obj["requires"] = a.requires;

  obj["payload"] = a.payload;

  return obj;
}

function serializeReply(r: MarkerReply): Record<string, unknown> {
  const obj: Record<string, unknown> = {};
  if (r.id !== undefined) obj["id"] = r.id;
  obj["author"] = r.author;
  if (r.principalId !== undefined) obj["principalId"] = r.principalId;
  if (r.principalKind !== undefined) obj["principalKind"] = r.principalKind;
  if (r.onBehalfOf !== undefined) obj["onBehalfOf"] = serializePrincipalRef(r.onBehalfOf);
  if (r.timestamp !== undefined) obj["timestamp"] = r.timestamp;
  obj["text"] = r.text;
  if (r.mentions !== undefined && r.mentions.length > 0) {
    obj["mentions"] = r.mentions.map(serializePrincipalRef);
  }
  return obj;
}

export function serializeMarker(a: Annotation): SerializeResult {
  const envelope = buildEnvelopeObject(a);
  const json = JSON.stringify(envelope);

  // Injection guard: the body must not contain '-->' which would prematurely
  // terminate the HTML comment and corrupt the document's comment structure.
  if (json.includes("-->")) {
    return { ok: false, error: "marker body must not contain '-->'" };
  }

  const marker = `<!-- @draftmesh${json} -->`;
  return { ok: true, marker };
}
