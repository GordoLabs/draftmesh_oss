/**
 * Provenance formatter (issue #765, spec specs/suggestion-provenance-design.md).
 *
 * ONE place that decides who a surface names as the subject of an act — a
 * marker stamp, a History row, or an audit row — and how that subject is
 * qualified (on behalf of, via, assurance, copyable id). Every string here is
 * attacker-controllable display text: render as React text only.
 *
 * DISPLAY ONLY. Nothing here changes what is written to audit rows, commits
 * or markers.
 */
import type { PrincipalKind } from "@draftmesh/contracts";
import { isGuestPrincipalId } from "@draftmesh/contracts";
import type { VersionHistoryItem } from "@draftmesh/engine/history/version-history";

export type ProvenanceSubjectKind = "agent" | "human" | "guest" | "none"; // "none" => muted, no avatar, no badge
export type ProvenanceAssurance =
  | "verified account"
  | "self-asserted"
  | "system"
  | "unattributed"
  | "recorded on a device"
  | "self-asserted · recorded on a device"
  | "unattributed · recorded on a device";

export interface Provenance {
  subject: string; // React text only. Never "Unknown" or "Someone".
  subjectKind: ProvenanceSubjectKind;
  onBehalfOf?: { name: string; principalId?: string };
  via?: string; // History §4.2 only: authorLabel(item.principal)
  assurance?: ProvenanceAssurance; // History only
  copyId?: string; // fallback states only
  deviceClaim?: "agent" | "disk"; // History only
  recordedOnDevice?: true; // History only
  /**
   * #1191 D10: a guest link's agent (a `gl_` id with principalKind "agent").
   * `subjectKind` stays "guest" so every guest rule still applies; this adds
   * the AI half for surfaces that render the guest badge themselves.
   */
  guestAgent?: true;
}

/** The guest badge's words for a provenance subject: "AI · Guest · unverified" for a guest link's agent. */
export function guestBadgeText(prov: Pick<Provenance, "guestAgent">): { text: string; ariaLabel: string } {
  return prov.guestAgent === true
    ? { text: "AI · Guest · unverified", ariaLabel: "agent, guest, unverified" }
    : { text: "Guest · unverified", ariaLabel: "guest, unverified" };
}

export interface MarkerStampInput {
  author: string | null | undefined;
  principalId?: string | null;
  principalKind?: PrincipalKind | string | null;
}

export const UNATTRIBUTED = "Unattributed";
export const UNRESOLVED_ACCOUNT = "an unresolved account";

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function nonEmptyId(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** `authorLabel` without importing the JSX module (keeps this file pure TS). */
function principalLabel(principal: string | null | undefined): string {
  return principal == null || principal === "" ? UNATTRIBUTED : principal;
}

export function markerProvenance(stamp: MarkerStampInput): Provenance {
  const name = nonEmpty(stamp.author);
  const id = nonEmptyId(stamp.principalId);
  if (name === null) {
    return id !== undefined
      ? { subject: UNATTRIBUTED, subjectKind: "none", copyId: id }
      : { subject: UNATTRIBUTED, subjectKind: "none" };
  }
  const subjectKind: ProvenanceSubjectKind = isGuestPrincipalId(id)
    ? "guest"
    : stamp.principalKind === "agent"
      ? "agent"
      : "human";
  return subjectKind === "guest" && stamp.principalKind === "agent"
    ? { subject: stamp.author as string, subjectKind, guestAgent: true }
    : { subject: stamp.author as string, subjectKind };
}

/** The engine fields #765 adds; read through a widened view so older shapes still type. */
interface HistoryProvenanceFields {
  actor?: {
    name: string | null;
    principalId?: string;
    principalKind?: PrincipalKind;
    source: "marker-stamp" | "device-claim";
    claim?: "agent" | "disk";
  };
  onBehalfOf?: { name: string; principalId: string };
  deviceRecorded?: true;
}

export function historyProvenance(item: VersionHistoryItem, verifiedAccount: boolean): Provenance {
  const extra = item as VersionHistoryItem & HistoryProvenanceFields;
  const actor = extra.actor;
  if (actor) {
    const name = nonEmpty(actor.name);
    const actorId = nonEmptyId(actor.principalId);
    const deviceClaim = actor.source === "device-claim" ? actor.claim : undefined;
    const recordedOnDevice = extra.deviceRecorded === true;
    const out: Provenance = {
      subject:
        deviceClaim === "disk"
          ? "Changed on disk"
          : deviceClaim === "agent" && name === null
            ? "An assistant"
            : name ?? UNATTRIBUTED,
      subjectKind:
        deviceClaim === "disk"
          ? "none"
          : deviceClaim === "agent"
            ? "agent"
            : name === null
              ? "none"
          : isGuestPrincipalId(actorId)
            ? "guest"
            : actor.principalKind === "agent"
              ? "agent"
              : "human",
      assurance:
        deviceClaim === "disk"
          ? recordedOnDevice ? "unattributed · recorded on a device" : "unattributed"
          : recordedOnDevice ? "self-asserted · recorded on a device" : "self-asserted",
      via: principalLabel(item.principal),
      ...(deviceClaim !== undefined ? { deviceClaim } : {}),
      ...(recordedOnDevice ? { recordedOnDevice: true as const } : {}),
    };
    if (deviceClaim === undefined && name === null && actorId !== undefined) out.copyId = actorId;
    if (out.subjectKind === "guest" && actor.principalKind === "agent") out.guestAgent = true;
    return out;
  }

  const principalPresent = item.principal != null && item.principal !== "";
  const subjectKind: ProvenanceSubjectKind =
    item.attribution === "guest" || isGuestPrincipalId(item.principalId)
      ? "guest"
      : item.principalKind === "agent"
        ? "agent"
        : !principalPresent
          ? "none"
          : "human";
  const out: Provenance = { subject: principalLabel(item.principal), subjectKind };
  if (subjectKind === "guest" && item.principalKind === "agent") out.guestAgent = true;
  if (extra.deviceRecorded === true) {
    out.assurance = "recorded on a device";
    out.via = principalLabel(item.principal);
    out.recordedOnDevice = true;
  }
  switch (extra.deviceRecorded === true ? undefined : item.attribution) {
    case "account":
      if (verifiedAccount) out.assurance = "verified account";
      break;
    case "self-asserted":
      out.assurance = "self-asserted";
      break;
    case "system":
      out.assurance = "system";
      break;
    case "agent":
      if (!verifiedAccount) out.assurance = "self-asserted";
      break;
    default:
      break;
  }
  const obo = extra.onBehalfOf;
  if (obo && nonEmpty(obo.name) !== null) {
    out.onBehalfOf = nonEmptyId(obo.principalId) !== undefined
      ? { name: obo.name, principalId: obo.principalId }
      : { name: obo.name };
  }
  return out;
}
