// useParticipants — workspace-wide mention/assign participant list
// (threaded-replies spec 2026-07-04; groups + mentionables: comment-mentions
// spec D7).
//
// Best-effort: reads the cross-doc marker sweep (shared + cached per host and
// workspace since issue #506 — see loadWorkspaceMarkerSweep) and
// derives unique principals from it (merged with the currently open doc's
// markers + self). The mentionables roster (cloud-only) is layered in FIRST so
// its entries — the ones that know `principalKind` — win the principalId-keyed
// dedup, the same agents-first rule document-view applies for the registry.
// Any failure (incl. the local daemon's 501) degrades silently to marker-
// derived participants — the typeahead must never block or error the composer.

import { useEffect, useMemo, useState } from "react";
import type { Annotation, PrincipalRef } from "@draftmesh/contracts";
import type { DaemonRequest } from "../connection/connection-store";
import type { CurrentPrincipal } from "./identity-store";
import { parseAnnotation } from "./doc-read-store";
import { dedupePrincipalRefs, deriveParticipants } from "./mentions";
import type { MentionableGroupRef } from "./mentions";
import { fetchMentionables } from "./mentionables";

export function markersQueryPath(ws: string): string {
  return `/v1/workspaces/${encodeURIComponent(ws)}/markers`;
}

// Issue #506: the unfiltered sweep reads every marker in every document of the
// workspace (~0.55 s server CPU at 2,000 docs), and it used to fire on EVERY
// doc open. `/mentionables` cannot replace it — it is cloud-only (the local
// daemon answers 501) and it never lists past commenters/assignees, which are
// exactly what the sweep contributes — so the sweep stays but is shared:
// cached per host (`request` identity — the shell's DaemonRequest is
// referentially stable) and per workspace, reused for a TTL, and marked stale
// by the shell when the workspace's files change. Staleness never fetches on
// its own: the next doc open does, so a burst of change events costs at most
// one sweep. A failed sweep is not cached.
export const MARKER_SWEEP_TTL_MS = 5 * 60 * 1000;
const SWEEP_TIMEOUT_MS = 5000;

interface SweepEntry {
  fetchedAt: number;
  stale: boolean;
  markers: Promise<Annotation[] | null>;
}

const sweepCaches = new WeakMap<DaemonRequest, Map<string, SweepEntry>>();

function sweepCacheFor(request: DaemonRequest): Map<string, SweepEntry> {
  let cache = sweepCaches.get(request);
  if (cache === undefined) {
    cache = new Map();
    sweepCaches.set(request, cache);
  }
  return cache;
}

async function fetchWorkspaceMarkerSweep(
  request: DaemonRequest,
  ws: string
): Promise<Annotation[] | null> {
  // The fetch is shared by every doc open, so no single caller's unmount may
  // abort it — only the timeout does.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SWEEP_TIMEOUT_MS);
  try {
    const res = await request(markersQueryPath(ws), { signal: controller.signal });
    if (!res.ok) return null; // silent fallback — doc-local participants still work
    const body = (await res.json()) as { items?: unknown };
    if (!Array.isArray(body.items)) return null;
    const markers: Annotation[] = [];
    for (const item of body.items) {
      if (item === null || typeof item !== "object") continue;
      const marker = parseAnnotation((item as Record<string, unknown>)["marker"]);
      if (marker !== null) markers.push(marker);
    }
    return markers;
  } catch {
    // Silent fallback (offline / abort) — never surface to the composer.
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Issue #506: the workspace's cross-doc marker sweep, fetched at most once per
 * {@link MARKER_SWEEP_TTL_MS} per host+workspace unless marked stale. `null`
 * means the sweep failed (and nothing was cached).
 */
export function loadWorkspaceMarkerSweep(
  request: DaemonRequest,
  ws: string,
  now: () => number = Date.now
): Promise<Annotation[] | null> {
  const cache = sweepCacheFor(request);
  const hit = cache.get(ws);
  if (hit !== undefined && !hit.stale && now() - hit.fetchedAt < MARKER_SWEEP_TTL_MS) {
    return hit.markers;
  }
  const entry: SweepEntry = {
    fetchedAt: now(),
    stale: false,
    markers: fetchWorkspaceMarkerSweep(request, ws),
  };
  cache.set(ws, entry);
  void entry.markers.then((markers) => {
    if (markers === null && cache.get(ws) === entry) cache.delete(ws);
  });
  return entry.markers;
}

/**
 * Issue #506: the shell calls this when `ws`'s files change (file/paths
 * events, a reconnect). It only marks the cached sweep stale — the next doc
 * open refetches — so a burst of events never fans out into sweeps.
 */
export function invalidateWorkspaceMarkerSweep(request: DaemonRequest, ws: string): void {
  const hit = sweepCaches.get(request)?.get(ws);
  if (hit !== undefined) hit.stale = true;
}

export interface ParticipantsAndGroups {
  participants: PrincipalRef[];
  /**
   * Mentionable groups, SEPARATE from participants on purpose: a group is not
   * a principal — it must reach the mention typeahead (a pick emits a
   * `{name, groupId}` ref) but never the Assign picker. Empty whenever the
   * mentionables fetch degraded.
   */
  groups: MentionableGroupRef[];
  /**
   * The mentionables roster said it may be incomplete (issue #471 D3: the
   * server capped or failed some lookups). False when it is complete, and
   * false when it degraded outright — then there is no roster to be partial.
   * Consumers that infer "exactly one person answers to this name" from the
   * list (the one-click re-send) must demand an exact match while it is true.
   */
  rosterPartial: boolean;
  /**
   * Issue #1168: the mentionables roster actually loaded for this workspace
   * (and this `revision`). False while it is in flight, on the local
   * daemon's 501 and on any failure — then the participant list is only the
   * names seen in markers, and "nobody on the list matches" says nothing
   * about who can open the document, so the composer's unlinked-mention
   * notice stays quiet.
   */
  rosterAvailable: boolean;
}

export function useParticipantsAndGroups(args: {
  request: DaemonRequest;
  ws: string | null;
  docMarkers: Annotation[];
  principal: CurrentPrincipal | null;
  /**
   * Issue #1168: bump to refetch the roster for the same workspace — the
   * document view passes its Share panel's close counter, so a person just
   * shared with is in the picker without a reload.
   */
  revision?: string | number;
}): ParticipantsAndGroups {
  const { request, ws, docMarkers, principal, revision } = args;
  const [wsMarkers, setWsMarkers] = useState<Annotation[]>([]);
  const [rosterRefs, setRosterRefs] = useState<PrincipalRef[]>([]);
  const [groups, setGroups] = useState<MentionableGroupRef[]>([]);
  const [rosterPartial, setRosterPartial] = useState(false);
  const [rosterAliases, setRosterAliases] = useState<ReadonlyMap<string, string>>(NO_ALIASES);
  const [rosterAvailable, setRosterAvailable] = useState(false);

  useEffect(() => {
    setRosterAvailable(false);
    setWsMarkers([]);
    setRosterRefs([]);
    setGroups([]);
    setRosterPartial(false);
    setRosterAliases(NO_ALIASES);
    if (ws === null) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SWEEP_TIMEOUT_MS);
    let cancelled = false;

    // Issue #506: the sweep comes from the per-host, per-workspace cache —
    // opening a second doc in the same workspace reuses it (or its in-flight
    // promise) instead of re-sweeping every document on the server.
    void loadWorkspaceMarkerSweep(request, ws).then((markers) => {
      if (!cancelled && markers !== null) setWsMarkers(markers);
    });

    // Mentionables in parallel — a null result IS the silent fallback.
    void (async () => {
      const mentionables = await fetchMentionables(request, ws, controller.signal);
      clearTimeout(timer);
      if (cancelled || mentionables === null) return;
      // Agents before people: an agent that is also a grantee must keep its
      // registry entry (the one carrying `principalKind: "agent"`).
      setRosterRefs([...mentionables.agents, ...mentionables.people]);
      setGroups(mentionables.groups);
      setRosterPartial(mentionables.partial);
      setRosterAliases(mentionables.aliases);
      setRosterAvailable(true);
    })();

    return () => {
      cancelled = true;
      controller.abort();
      clearTimeout(timer);
    };
  }, [request, ws, revision]);

  // The picker is roster + markers, and the marker half is deliberately NOT
  // narrowed across a tenant boundary (issue #299, decided 2026-09-14): D8
  // narrows who holds a GRANT, which is governance, not who is NAMED in a
  // document the caller can already open at view. Assignment is routing — the
  // addressee still needs their own grant to act.
  //
  // Issue #645: a marker-derived ref stamped with an id the roster lists as
  // an ALIAS of one of its people (the WorkOS user id behind a principal row)
  // is re-keyed to that person's roster id first, so the id-keyed dedup below
  // folds the two into one entry — the roster's, which knows the kind. Left
  // as they came, the same teammate sat in the picker twice, and a typed name
  // matched "more than one person" and notified nobody.
  //
  // Issue #1289: a marker-derived ref with no principal id is dropped. It is a
  // name somebody typed without picking it (a `{name}` mention, an assignee
  // that matched nobody, an author stamped by name alone), so it reaches no
  // account: offered in the picker, it sorted first as the exact-name match,
  // was pre-highlighted above the real "Marisol Vega", and every pick posted
  // to nobody. The roster and id-stamped past commenters are what stays.
  const participants = useMemo(
    () =>
      dedupePrincipalRefs([
        ...rosterRefs,
        ...deriveParticipants([...wsMarkers, ...docMarkers], principal)
          .filter(isLinkedRef)
          .map((ref) => canonicalRef(ref, rosterAliases)),
      ]),
    [rosterRefs, rosterAliases, wsMarkers, docMarkers, principal]
  );

  return useMemo(
    () => ({ participants, groups, rosterPartial, rosterAvailable }),
    [participants, groups, rosterPartial, rosterAvailable]
  );
}

const NO_ALIASES: ReadonlyMap<string, string> = new Map();

/** #1289: the ref names an account — it carries a non-empty principal id. */
function isLinkedRef(ref: PrincipalRef): boolean {
  return ref.principalId !== undefined && ref.principalId !== "";
}

/** #645: the ref, re-keyed to the roster id its stamp is an alias of; unchanged otherwise. */
function canonicalRef(ref: PrincipalRef, aliases: ReadonlyMap<string, string>): PrincipalRef {
  if (ref.principalId === undefined || ref.principalId === "") return ref;
  const rosterId = aliases.get(ref.principalId);
  return rosterId === undefined ? ref : { ...ref, principalId: rosterId };
}

export function useParticipants(args: {
  request: DaemonRequest;
  ws: string | null;
  docMarkers: Annotation[];
  principal: CurrentPrincipal | null;
}): PrincipalRef[] {
  return useParticipantsAndGroups(args).participants;
}
