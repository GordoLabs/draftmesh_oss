// Identity store (IDENT-003).
//
// Reads the signed-in identity via:
//   GET  /v1/identity
//        -> 200 { principalId, displayName, email, principalKind }
//
// Honesty invariants — enforced throughout:
//   1. NEVER render "Unknown". Error state carries lastKnown (may be null on
//      first load failure). Loading state is distinct from a missing identity.
//   2. Defensive parsing of all daemon responses. AbortController on load().
//   3. load() failures -> error state w/ lastKnown; never throws.
//   4. AbortError from load() unmount -> return early, no state update (unmount-safe).
//      AbortError from load() timeout -> error state w/ lastKnown (same as other failures).

import type { DaemonRequest } from "../connection/connection-store";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface CurrentPrincipal {
  principalId: string;
  displayName: string;
  email: string | null;
  principalKind: "user" | "service_account" | "agent";
  /**
   * Every OTHER id the host knows this person by (issue #274). The cloud host
   * stamps writes with the WorkOS user id (`principalId`) but its sign-off
   * picker addresses a request by the principal ROW id, which arrives here —
   * so "addressed to me" and the addressee decide-right read the whole set
   * (`principalIds`). Absent from a local daemon and from any older server;
   * absent and empty mean the same thing.
   */
  aliases?: readonly string[];
  /**
   * Issue #1036: this person may open the Ops console. Present only as `true`,
   * only from a cloud host whose console is configured and only for a person's
   * own session that host's operator mark admits. A navigation hint for the
   * account menu, never authority: the console routes keep their own check.
   */
  hostOperator?: true;
  /**
   * Issue #1713: this person may open the copyright takedowns page
   * (`/?ops=takedowns`). Present only as `true`, only from a host that
   * composes the takedown service and only for a host operator's own session.
   * A navigation hint, never authority: every operator route checks again.
   */
  operatorTakedowns?: true;
  /**
   * Issue #1709: this person may open the deletions page (`/?ops=deletions`),
   * where a host operator deletes a workspace or an account on a written
   * request. Present only as `true`, only from a host that composes the
   * deletion service and only for a host operator's own session. A navigation
   * hint, never authority: every operator route checks again.
   */
  operatorDeletions?: true;
  /**
   * Issue #1709 phase 2: this host serves the self-serve deletion door
   * (DRAFTMESH_ACCOUNT_DELETION=self-serve). Present only as `true`, only from
   * such a host and only for a person's own session. Absent, which is every
   * host by default, nothing of self-serve deletion is offered or requested.
   * A navigation hint, never authority: each deletion route authorizes on its
   * own.
   */
  selfServeDeletion?: true;
}

/**
 * The ids `principal` answers to, in the shape the engine's "addressed to
 * me" rules read (`addresseeDecideRight`, `refMatchesStamp`). Every surface
 * that asks whether a request names the signed-in person goes through this,
 * so the desktop, the phone and the door widen together or not at all.
 */
export function principalIds(
  principal: Pick<CurrentPrincipal, "principalId" | "aliases">
): { principalId: string; aliases?: readonly string[] } {
  return {
    principalId: principal.principalId,
    ...(principal.aliases !== undefined && principal.aliases.length > 0
      ? { aliases: principal.aliases }
      : {}),
  };
}

export type IdentityState =
  /** Initial state — load() has not been called yet. No fetch in flight. */
  | { kind: "idle" }
  /** load() has been called and the fetch is in flight. */
  | { kind: "loading" }
  | { kind: "ready"; principal: CurrentPrincipal }
  /** load failed: show lastKnown/seed, never block, never "Unknown". */
  | { kind: "error"; lastKnown: CurrentPrincipal | null };

export interface IdentityStore {
  getState(): IdentityState;
  subscribe(fn: () => void): () => void;
  /**
   * GET /v1/identity (AbortController-wired). On parse/network failure ->
   * error state w/ lastKnown; logs "web.identity.load_failed". Never rejects.
   * AbortError is swallowed cleanly (state not updated — unmount-safe).
   */
  load(): Promise<void>;
  /**
   * Read the identity again, QUIETLY (issue #1709): a `ready` state stays
   * `ready` while the read is in flight, so nothing that renders from the
   * principal unmounts, and a failed read keeps the principal it had. For a
   * fact on the identity that an act of this session just changed (a deletion
   * request made or cancelled). Before a first successful read it is `load()`.
   * Never rejects.
   */
  refresh(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const VALID_PRINCIPAL_KINDS = new Set<string>(["user", "service_account", "agent"]);

function isPrincipalKind(v: unknown): v is CurrentPrincipal["principalKind"] {
  return typeof v === "string" && VALID_PRINCIPAL_KINDS.has(v);
}

/**
 * Validate-then-use parse of GET /v1/identity or PUT /v1/identity body.
 * Returns null when the response does not match the expected shape.
 */
function parsePrincipal(raw: unknown): CurrentPrincipal | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const principalId = rec["principalId"];
  const displayName = rec["displayName"];
  const email = rec["email"];
  const principalKind = rec["principalKind"];
  if (typeof principalId !== "string" || principalId === "") return null;
  if (typeof displayName !== "string") return null;
  // email must be a string or null — undefined / number / object are malformed.
  if (email !== null && typeof email !== "string") return null;
  if (!isPrincipalKind(principalKind)) return null;
  // `aliases` (#274) is optional on the wire and absent from older servers.
  // A malformed list drops to none rather than failing the identity: the
  // alias widens one recognition, the identity carries everything else.
  const rawAliases = rec["aliases"];
  const aliases = Array.isArray(rawAliases)
    ? rawAliases.filter((a): a is string => typeof a === "string" && a !== "" && a !== principalId)
    : [];
  return {
    principalId,
    displayName,
    email: email as string | null,
    principalKind,
    ...(aliases.length > 0 ? { aliases } : {}),
    // #1036: only a literal `true` offers the Ops console; anything else is
    // no door, never a parse failure.
    ...(rec["hostOperator"] === true ? { hostOperator: true as const } : {}),
    // #1713: the same rule for the copyright takedowns page.
    ...(rec["operatorTakedowns"] === true ? { operatorTakedowns: true as const } : {}),
    // #1709: the same rule for the deletions page.
    ...(rec["operatorDeletions"] === true ? { operatorDeletions: true as const } : {}),
    // #1709 phase 2: the self-serve deletion door, on the same rule.
    ...(rec["selfServeDeletion"] === true ? { selfServeDeletion: true as const } : {}),
  };
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createIdentityStore(request: DaemonRequest): IdentityStore {
  let state: IdentityState = { kind: "idle" };
  const listeners = new Set<() => void>();

  // Stale-drop: each load() bumps the generation; responses from prior
  // generations are discarded so a re-mount or retry never races.
  let loadGeneration = 0;

  function setState(next: IdentityState): void {
    state = next;
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // subscriber errors are swallowed to preserve state-machine integrity
      }
    }
  }

  /** lastKnown from current state — null when no principal has ever loaded. */
  function resolveLastKnown(): CurrentPrincipal | null {
    if (state.kind === "ready") return state.principal;
    if (state.kind === "error") return state.lastKnown;
    // idle or loading: no principal yet
    return null;
  }

  // ---------------------------------------------------------------------------
  // load()
  // ---------------------------------------------------------------------------

  async function doLoad(): Promise<void> {
    loadGeneration += 1;
    const gen = loadGeneration;

    // Capture lastKnown BEFORE the loading transition wipes the prior principal,
    // so a failed reload still surfaces the previously-loaded identity.
    const priorKnown = resolveLastKnown();

    // Transition to loading (from idle or a prior state) so the UI knows a
    // fetch is in flight. This must happen synchronously before the first await.
    setState({ kind: "loading" });

    let timedOut = false;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 5000);

    let res: Response;
    try {
      res = await request("/v1/identity", { signal: controller.signal });
    } catch (err) {
      clearTimeout(timer);
      if ((err as { name?: string } | null)?.name === "AbortError") {
        if (timedOut) {
          // Timeout abort: treat as a real failure — not an unmount.
          if (gen !== loadGeneration) return; // stale
          console.warn("[web.identity.load_failed] request timeout"); // eslint-disable-line no-console
          setState({ kind: "error", lastKnown: priorKnown });
        }
        // Not timedOut: genuine unmount — skip state update.
        return;
      }
      if (gen !== loadGeneration) return; // stale
      console.warn("[web.identity.load_failed] transport error", err); // eslint-disable-line no-console
      setState({ kind: "error", lastKnown: priorKnown });
      return;
    }

    let body: unknown = null;
    try {
      body = await res.json();
    } catch (err) {
      if ((err as { name?: string } | null)?.name === "AbortError") {
        if (!timedOut) return; // unmount: skip state update (finally will clearTimeout)
        if (gen !== loadGeneration) return;
        // Timeout during body read: treat as failure.
        console.warn("[web.identity.load_failed] body-read timeout"); // eslint-disable-line no-console
        setState({ kind: "error", lastKnown: priorKnown });
        return;
      }
      body = null;
    } finally {
      clearTimeout(timer);
    }

    if (gen !== loadGeneration) return; // stale

    if (!res.ok) {
      console.warn("[web.identity.load_failed] non-ok response", res.status); // eslint-disable-line no-console
      setState({ kind: "error", lastKnown: priorKnown });
      return;
    }

    const principal = parsePrincipal(body);
    if (principal === null) {
      console.warn("[web.identity.load_failed] malformed body"); // eslint-disable-line no-console
      setState({ kind: "error", lastKnown: priorKnown });
      return;
    }

    setState({ kind: "ready", principal });
  }

  // ---------------------------------------------------------------------------
  // refresh(): the quiet re-read
  // ---------------------------------------------------------------------------

  async function doRefresh(): Promise<void> {
    // Nothing to keep on screen yet: this is an ordinary load.
    if (state.kind !== "ready") return doLoad();
    loadGeneration += 1;
    const gen = loadGeneration;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    let body: unknown = null;
    let ok = false;
    try {
      const res = await request("/v1/identity", { signal: controller.signal });
      ok = res.ok;
      body = await res.json();
    } catch {
      ok = false;
    } finally {
      clearTimeout(timer);
    }
    if (gen !== loadGeneration) return; // a later load or refresh owns the state
    const principal = ok ? parsePrincipal(body) : null;
    // A failed quiet read changes nothing: the principal on screen stays.
    if (principal === null) return;
    setState({ kind: "ready", principal });
  }

  // ---------------------------------------------------------------------------
  // Public interface
  // ---------------------------------------------------------------------------

  return {
    getState: () => state,
    subscribe(fn: () => void): () => void {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    load(): Promise<void> {
      return doLoad().catch((err: unknown) => {
        console.warn("[web.identity.load_failed] unexpected error", err); // eslint-disable-line no-console
        setState({ kind: "error", lastKnown: resolveLastKnown() });
      });
    },
    refresh(): Promise<void> {
      return doRefresh().catch(() => {
        // Quiet in failure too: the state is whatever it was.
      });
    },
  };
}
