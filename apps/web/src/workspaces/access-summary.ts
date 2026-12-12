// Issue #1185: what the document header says about the reader's access, and why.
//
// The header used to print "Read only" whenever fewer than two document modes
// were on offer — a MODE count, not an access fact — so a comment grantee was
// told they could only read a document they could in fact comment on, with no
// word on where the access came from. This module owns both halves of the
// answer, as pure functions:
//
//   - `accessPillLabel`: the rung the reader can USE on this document
//     ("Can comment" / "Can suggest" / "Read only").
//   - `accessSourceLine`: where that rung came from, off the two response
//     headers the cloud host sends on a doc GET (`x-dm-access-source`,
//     `x-dm-access-group`). Both are absent for an owner, for the local
//     daemon and on an older host.
//
// Honest-surface hints only, never a boundary: the server re-checks the grant
// on every write whatever this renders.

import { capabilityAtLeast, type Capability } from "@draftmesh/contracts";
import { CAPABILITY_LABEL } from "./capability-label";

/**
 * Where the reader's access to this document comes from (#1185 D2). Mirrors
 * the engine's `DocAccessSource`; the web keeps its own parser, as it does for
 * `x-dm-capability`.
 *
 * - `document` / `workspace`: a grant on this document, or a workspace-wide
 *   (`*`) grant. `group` is non-null when the winning grant was a group's; its
 *   `name` is null when the host could not (or did not) say it.
 * - `member`: derived read membership — the reader has access to something
 *   else in the workspace.
 * - `auditor`: admitted by the auditor role, not a grant.
 */
export type AccessSource =
  | { kind: "document" | "workspace"; group: { name: string | null } | null }
  | { kind: "member" }
  | { kind: "auditor" };

export const ACCESS_SOURCE_HEADER = "x-dm-access-source";
export const ACCESS_GROUP_HEADER = "x-dm-access-group";

/** A group name longer than this is cut: the line sits in a tooltip and a small popover. */
const GROUP_NAME_MAX = 100;

function decodeGroupName(raw: string | null): string | null {
  if (raw === null) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  const trimmed = decoded.trim();
  if (trimmed.length === 0) return null;
  return trimmed.length > GROUP_NAME_MAX ? trimmed.slice(0, GROUP_NAME_MAX) : trimmed;
}

/**
 * Parse the access-source header pair. Lenient: an absent or unknown source
 * token gives null (the line then falls back to "granted by the owner or an
 * admin"), and a missing or badly percent-encoded group name gives a group
 * with a null name ("via a group") rather than failing the read.
 */
export function parseAccessSource(get: (header: string) => string | null): AccessSource | null {
  const raw = get(ACCESS_SOURCE_HEADER);
  if (raw === null) return null;
  const token = raw.trim().toLowerCase();
  switch (token) {
    case "document":
    case "workspace":
      return { kind: token, group: null };
    case "document-group":
      return { kind: "document", group: { name: decodeGroupName(get(ACCESS_GROUP_HEADER)) } };
    case "workspace-group":
      return { kind: "workspace", group: { name: decodeGroupName(get(ACCESS_GROUP_HEADER)) } };
    case "member":
      return { kind: "member" };
    case "auditor":
      return { kind: "auditor" };
    default:
      return null;
  }
}

export type AccessPillLabel = "Can comment" | "Can suggest" | "Read only";

/**
 * The header pill's label (#1185 D1). "Can suggest" needs both the rung and a
 * Suggest mode for this format; "Can comment" needs the rung, a format that
 * carries markers, and a grant rather than a role (the auditor reads
 * everything and changes nothing). Anything else — a `view` ceiling, an
 * unrestricted (null) ceiling that still reached here — is "Read only".
 */
export function accessPillLabel(args: {
  capability: Capability | null;
  docSupportsMarkers: boolean;
  suggestOffered: boolean;
  roleAdmitted: boolean;
}): AccessPillLabel {
  const { capability } = args;
  if (capability === null) return "Read only";
  if (capabilityAtLeast(capability, "suggest") && args.suggestOffered) return "Can suggest";
  if (capabilityAtLeast(capability, "comment") && args.docSupportsMarkers && !args.roleAdmitted) {
    return "Can comment";
  }
  return "Read only";
}

/** "Can comment" → "Comment": the rung word, from the one shared label table. */
function rungWord(capability: Capability): string {
  return CAPABILITY_LABEL[capability].replace(/^Can /, "").replace(/^./, (c) => c.toUpperCase());
}

/**
 * One line saying where the reader's access comes from (#1185 D5), e.g.
 * "via group W-7 team · workspace-wide Comment".
 */
export function accessSourceLine(args: {
  capability: Capability | null;
  source: AccessSource | null;
  reviewerSeat: boolean;
}): string {
  const { capability, source } = args;
  const rung = capability !== null ? rungWord(capability) : null;
  let line: string;
  if (source === null) {
    line = rung !== null ? `Access granted by the owner or an admin · ${rung}` : "Access granted by the owner or an admin";
  } else if (source.kind === "member") {
    line = "You can read this because you have access to something else in this workspace";
  } else if (source.kind === "auditor") {
    line = "Auditor role · read everything, change nothing";
  } else {
    const who =
      source.group === null
        ? "Granted to you directly"
        : source.group.name !== null
          ? `via group ${source.group.name}`
          : "via a group";
    if (source.kind === "workspace") {
      line = rung !== null ? `${who} · workspace-wide ${rung}` : `${who} · workspace-wide`;
    } else {
      line = rung !== null ? `${who} · this document · ${rung}` : `${who} · this document`;
    }
  }
  return args.reviewerSeat ? `${line} · Reviewer seat` : line;
}
