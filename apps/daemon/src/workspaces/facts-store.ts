// The workspace-facts seam (issue #257, specs/workspace-types-design.md D1/D4):
// a workspace's KIND and the `part_of` links it sits in, read and written
// through one interface so both hosts answer the same routes.
//
// Two implementations, one contract:
//   - LOCAL   — manifest-backed (`<stateDir>/workspaces.json`,
//               `PersistedWorkspace.kind` / `.partOf`). Every registered
//               workspace belongs to the device user, so ownership is
//               trivially satisfied.
//   - CLOUD   — Postgres-backed (`workspace.kind`, `workspace_link`). Owner
//               scoping is real: `workspace.owner_id` must equal the caller's
//               principal for BOTH ends of a link.
//
// The store — not the route — ENFORCES authorization. That is deliberate: the
// spec's D4 rule ("both ends must be the caller's own workspaces") is a fact
// about the graph, and a route-level check would have to be restated at every
// door that can write one (the PATCH route, the two link routes, the cloud
// create body's `partOf`, and the MCP tools). One implementation, one place to
// get it wrong.

import type { SyncErrorCode } from "@draftmesh/contracts";
import type { AgentMemoryPolicy, SkillInstallGate, WorkspaceKind } from "@draftmesh/contracts";
import type { DocAccessContext } from "@draftmesh/engine/docs/doc-store";

/**
 * The stored facts about one workspace, as the store holds them — NOT as a
 * caller sees them. `partOf` is raw parent ids with no visibility filtering
 * and no name/kind resolution; turning those into `WorkspaceLink[]` is the
 * READ surface's job, against the caller's own visible workspace list (D4:
 * "a workspace the caller cannot see is omitted, never opaque").
 */
export interface WorkspaceFacts {
  /** `null` means nobody has chosen — it renders as Project (D1). */
  kind: WorkspaceKind | null;
  /**
   * Parent workspace ids: this workspace is `part_of` each of them — the
   * edges its OWNER holds outright (both ends theirs). Since #264 that is a
   * subset of the graph, not all of it: a cross-owner parent lives in
   * `consented`, never here. This split is what keeps the declarative sync
   * door (`/sync/update-workspace-facts`, which diffs a device's whole set
   * against this field and unlinks the rest) from ever touching an edge one
   * owner cannot speak for.
   */
  partOf: string[];
  /** Workspace ids connected to this one by the symmetric `related` relation — owned-both, as `partOf`. */
  related: string[];
  /**
   * Issue #264 D5: the CROSS-OWNER edges touching this workspace, by
   * counterpart id — each one accepted by the other owner. Optional because
   * only the cloud store can hold one; the local host, whose every
   * registration is the device user's, never sets it, and absent reads as
   * none. The device-facing projections (the account list, the write-through)
   * omit these by construction; the read resolver and the cycle walk read the
   * table directly and see them.
   */
  consented?: { partOf: string[]; related: string[] };
  /**
   * Issue #707: the owner's remember policy for a memory workspace, on the
   * `kind` fact's path (cloud-canonical, manifest-cached). `null` = not
   * chosen, which reads as "direct" (still capped by an org ceiling).
   *
   * OPTIONAL, and ABSENT reads exactly as `null` — the `consented` precedent:
   * a store that predates the fact (the cloud Postgres store until it learns
   * the column, a test double) still satisfies this interface, and a row that
   * never chose a policy keeps its pre-#707 shape. Every transform that
   * rebuilds a facts value must SPREAD the current one, or a retype or a link
   * silently erases the policy.
   */
  agentMemoryPolicy?: AgentMemoryPolicy | null;
  /** Issue #707: a skill workspace's install gate. Absent/`null` = not chosen, reads as "latest". */
  skillInstallGate?: SkillInstallGate | null;
}

/** Local relation degree ceiling, enforced before either endpoint changes. */
export const MAX_RELATED_WORKSPACES = 64;

export function requireRelatedCapacity(
  leftWs: string,
  leftPeers: readonly string[],
  rightWs: string,
  rightPeers: readonly string[]
): void {
  if (
    (!leftPeers.includes(rightWs) && leftPeers.length >= MAX_RELATED_WORKSPACES) ||
    (!rightPeers.includes(leftWs) && rightPeers.length >= MAX_RELATED_WORKSPACES)
  ) {
    throw new WorkspaceFactsError(
      "bad_request",
      `a workspace can be related to at most ${MAX_RELATED_WORKSPACES} peers`
    );
  }
}

/**
 * Recover adjacency as unordered edges, in stable opaque-id order. A pair is
 * retained only when every locally held endpoint has room, so overloaded,
 * one-sided input cannot become an asymmetric or order-dependent graph.
 * Unknown cloud peers count toward the held endpoint's degree, but never
 * manufacture a local record.
 */
export function normalizeRelatedAdjacency(
  input: ReadonlyMap<string, readonly string[]>
): Map<string, string[]> {
  const edges = new Map<string, [string, string]>();
  for (const [ws, peers] of input) {
    for (const peer of peers) {
      if (peer === "" || peer === ws) continue;
      const pair: [string, string] = ws < peer ? [ws, peer] : [peer, ws];
      edges.set(JSON.stringify(pair), pair);
    }
  }
  const ordered = [...edges.values()].sort(([a, b], [c, d]) =>
    a !== c ? (a < c ? -1 : 1) : b === d ? 0 : b < d ? -1 : 1
  );
  const out = new Map<string, string[]>(
    [...input.keys()].map((ws): [string, string[]] => [ws, []])
  );
  for (const [leftWs, rightWs] of ordered) {
    const left = out.get(leftWs);
    const right = out.get(rightWs);
    if (
      (left !== undefined && left.length >= MAX_RELATED_WORKSPACES) ||
      (right !== undefined && right.length >= MAX_RELATED_WORKSPACES)
    ) continue;
    left?.push(rightWs);
    right?.push(leftWs);
  }
  return out;
}

/** The facts of a workspace with nothing stored — the answer for any unknown id. */
export const EMPTY_WORKSPACE_FACTS: WorkspaceFacts = Object.freeze({
  kind: null,
  partOf: Object.freeze([]) as unknown as string[],
  related: Object.freeze([]) as unknown as string[],
});

/**
 * A refusal from the facts store, carrying the wire code the HTTP layer will
 * classify. A thrown, typed carrier rather than a `{ ok: false, code }` result
 * because every mutator here has exactly one success shape (`void`) and three
 * failure modes that no caller can act on differently — and because a route
 * that forgets to check a result silently succeeds, while one that forgets to
 * catch this fails loudly as a 500.
 *
 * Catch with `isWorkspaceFactsError` and classify from `.code`; never match on
 * `.message`, which is for logs and humans.
 */
export class WorkspaceFactsError extends Error {
  readonly code: SyncErrorCode;

  constructor(code: SyncErrorCode, message: string) {
    super(message);
    this.name = "WorkspaceFactsError";
    this.code = code;
  }
}

/** Narrow an unknown thrown value to a facts-store refusal. */
export function isWorkspaceFactsError(value: unknown): value is WorkspaceFactsError {
  return value instanceof WorkspaceFactsError;
}

/**
 * Read and write the kind + links of the workspaces this host holds.
 *
 * READS (`get`, `getMany`) are unauthorized on purpose: they answer with facts
 * about a workspace the caller has already been authorized to see by the
 * surface asking (the workspace directory, the map route), and adding a second
 * gate here would make an absent fact indistinguishable from a denied one.
 *
 * WRITES (`setKind`, `link`, `unlink`) enforce ownership themselves and throw
 * `WorkspaceFactsError`:
 *   - `link_not_owner` (403) — the caller does not own the workspace, or, for
 *     a link, does not own BOTH ends. Owning the child and merely being able
 *     to SEE the parent is NOT enough (D4): under that looser rule a grantee
 *     of one shared document could make a workspace of theirs appear in
 *     someone else's "Contains" list, unremovably.
 *   - `link_cycle` (409) — the link would make a workspace part of itself,
 *     directly or transitively.
 *
 * `children` is the reverse index: which workspaces name `ws` as a parent. It
 * takes a `ctx` because the cloud implementation scopes the query to rows the
 * caller can see; the resolved rendering still filters again at the read
 * surface.
 */
export interface WorkspaceFactsStore {
  get(ws: string): Promise<WorkspaceFacts>;
  /**
   * The batch read the workspace LIST uses — one round trip for N workspaces,
   * never N. Ids with nothing stored are present in the map with
   * `EMPTY_WORKSPACE_FACTS`-shaped values, so a caller never has to
   * distinguish "absent" from "untyped".
   */
  getMany(ws: string[]): Promise<Map<string, WorkspaceFacts>>;
  setKind(ws: string, kind: WorkspaceKind | null, ctx: DocAccessContext): Promise<void>;
  /**
   * Issue #707: set (or, with `null`, clear) a memory workspace's remember
   * policy. Same authorization and refusals as `setKind`. OPTIONAL so a store
   * that does not hold the fact yet still satisfies the interface; the PATCH
   * route answers 501 `feature_unavailable` when it is absent rather than
   * pretending the write landed.
   */
  setAgentMemoryPolicy?(ws: string, policy: AgentMemoryPolicy | null, ctx: DocAccessContext): Promise<void>;
  /** Issue #707: set (or clear) a skill workspace's install gate — `setAgentMemoryPolicy`'s terms. */
  setSkillInstallGate?(ws: string, gate: SkillInstallGate | null, ctx: DocAccessContext): Promise<void>;
  /** `childWs` becomes part of `parentWs`. Idempotent: re-linking is a no-op. */
  link(childWs: string, parentWs: string, ctx: DocAccessContext): Promise<void>;
  /**
   * Idempotent: unlinking what is not linked is a no-op, not a 404.
   *
   * WHAT EACH HOST REQUIRES, stated because the two differ and the difference
   * is deliberate. D4 binds the CLOUD: removing a link needs ownership of BOTH
   * ends, because the same rule that says who may draw a link says who may
   * remove one, and a parent owner has to be able to reason about their
   * "Contains" list. The LOCAL host has no ownership to check — every
   * registered workspace is the device user's — so what it requires instead is
   * that the CHILD be registered here, and deliberately not the parent: a
   * parent since unregistered leaves a dangling id in the child's manifest
   * record, and demanding it exist would make that id unremovable.
   *
   * The consequence to know about: on the cloud, a stale edge to a workspace
   * the caller no longer owns (deleted, or transferred) is not removable
   * through this door. Accepted for v1 rather than loosened, because loosening
   * it is a D4 amendment, not an implementation choice.
   *
   * THE ONE AMENDMENT (#264 D3): a CONSENTED edge — one the other owner
   * accepted through `workspace_link_request` — is a fact two people hold
   * jointly, so the owner of EITHER end may remove it. The cloud store reads
   * that off the row (`consented_by IS NOT NULL`); a same-owner row keeps
   * owner-of-both. The local host never holds a consented edge.
   *
   * `createInMemoryWorkspaceFactsStore` predicts whichever host it is
   * configured for: with `ownerOf` supplied it takes the cloud rule, without
   * it (the default) every write is authorized, which is the local posture.
   */
  unlink(childWs: string, parentWs: string, ctx: DocAccessContext): Promise<void>;
  /**
   * Join two workspaces symmetrically. Idempotent; neither endpoint is privileged.
   * New local growth beyond 64 peers at either end is `bad_request`.
   */
  relate(leftWs: string, rightWs: string, ctx: DocAccessContext): Promise<void>;
  /**
   * Internal rollback seam: restore a previously existing edge, including a
   * cloud-authoritative legacy edge above the local growth ceiling. Callers
   * must reserve both endpoints for the entire mutation/rollback lifecycle.
   * Never expose this as a route or tool; authorization and existence still apply.
   */
  restoreRelated?(leftWs: string, rightWs: string, ctx: DocAccessContext): Promise<void>;
  /** Remove a symmetric relation. Idempotent. */
  unrelate(leftWs: string, rightWs: string, ctx: DocAccessContext): Promise<void>;
  /** Workspace ids that are `part_of` `ws` — the "Contains" side. */
  children(ws: string, ctx: DocAccessContext): Promise<string[]>;
}

export interface InMemoryWorkspaceFactsStoreOptions {
  /**
   * Who owns a workspace, for the D4 ownership rule. Return the owning
   * principal id, or `null` for "no owner recorded".
   *
   * The DEFAULT — omitting this — is the LOCAL host's posture: every
   * workspace is the device user's, so every write is authorized. Pass one to
   * exercise the cloud posture (and the `link_not_owner` path) in a test.
   *
   * A workspace whose owner is `null` is treated as unowned and refuses every
   * write, which is the safe direction: a test that forgets to register an
   * owner gets a 403, never an accidental success.
   */
  ownerOf?: (ws: string) => string | null;
  /** Seed facts, by workspace id. Copied, not aliased. */
  seed?: Record<string, Partial<WorkspaceFacts>>;
}

/**
 * An in-memory `WorkspaceFactsStore` that enforces the real ownership and
 * cycle rules — the double every later stage tests routes and renderers
 * against, so a test can no longer pass against a permissive stub and fail
 * against Postgres.
 */
export function createInMemoryWorkspaceFactsStore(
  options: InMemoryWorkspaceFactsStoreOptions = {}
): WorkspaceFactsStore {
  const facts = new Map<string, WorkspaceFacts>();
  for (const [ws, seeded] of Object.entries(options.seed ?? {})) {
    facts.set(ws, {
      kind: seeded.kind ?? null,
      partOf: [...(seeded.partOf ?? [])],
      related: [...(seeded.related ?? [])],
      ...(seeded.agentMemoryPolicy != null ? { agentMemoryPolicy: seeded.agentMemoryPolicy } : {}),
      ...(seeded.skillInstallGate != null ? { skillInstallGate: seeded.skillInstallGate } : {}),
    });
  }

  // Normalize a one-sided fixture when both endpoints exist. This mirrors the
  // local manifest reader's recovery from an interrupted/manual edit.
  for (const [ws, value] of facts) {
    for (const peer of value.related) {
      const other = facts.get(peer);
      if (peer !== ws && other !== undefined && !other.related.includes(ws)) other.related.push(ws);
    }
  }

  const read = (ws: string): WorkspaceFacts =>
    facts.get(ws) ?? { kind: null, partOf: [], related: [] };
  const mutable = (ws: string): WorkspaceFacts => {
    const existing = facts.get(ws);
    if (existing) return existing;
    const fresh: WorkspaceFacts = { kind: null, partOf: [], related: [] };
    facts.set(ws, fresh);
    return fresh;
  };

  // Default: the local host's posture — the device user owns everything.
  const requireOwner = (ws: string, ctx: DocAccessContext): void => {
    if (!options.ownerOf) return;
    const owner = options.ownerOf(ws);
    if (owner === null || owner !== ctx.principalId) {
      throw new WorkspaceFactsError(
        "link_not_owner",
        `workspace ${ws} is not owned by the caller`
      );
    }
  };

  /**
   * True when `candidateAncestor` is `start`, or is reachable from `start` by
   * walking `partOf` upward. A visited set is not an optimization: `partOf` is
   * many-parents, so the graph is a DAG (a diamond would otherwise be re-walked
   * exponentially) and inconsistent stored data would loop forever.
   */
  const reachesUpward = (start: string, candidateAncestor: string): boolean => {
    const seen = new Set<string>();
    const stack = [start];
    while (stack.length > 0) {
      const current = stack.pop() as string;
      if (current === candidateAncestor) return true;
      if (seen.has(current)) continue;
      seen.add(current);
      stack.push(...read(current).partOf);
    }
    return false;
  };

  /** A copy; the two #707 facts appear only when chosen (absent reads as null). */
  const copyOf = (value: WorkspaceFacts): WorkspaceFacts => ({
    kind: value.kind,
    partOf: [...value.partOf],
    related: [...value.related],
    ...(value.agentMemoryPolicy != null ? { agentMemoryPolicy: value.agentMemoryPolicy } : {}),
    ...(value.skillInstallGate != null ? { skillInstallGate: value.skillInstallGate } : {}),
  });

  return {
    async get(ws) {
      return copyOf(read(ws));
    },

    async getMany(wsIds) {
      const out = new Map<string, WorkspaceFacts>();
      for (const ws of wsIds) out.set(ws, copyOf(read(ws)));
      return out;
    },

    async setKind(ws, kind, ctx) {
      requireOwner(ws, ctx);
      mutable(ws).kind = kind;
    },

    async setAgentMemoryPolicy(ws, policy, ctx) {
      requireOwner(ws, ctx);
      const target = mutable(ws);
      if (policy === null) delete target.agentMemoryPolicy;
      else target.agentMemoryPolicy = policy;
    },

    async setSkillInstallGate(ws, gate, ctx) {
      requireOwner(ws, ctx);
      const target = mutable(ws);
      if (gate === null) delete target.skillInstallGate;
      else target.skillInstallGate = gate;
    },

    async link(childWs, parentWs, ctx) {
      requireOwner(childWs, ctx);
      requireOwner(parentWs, ctx);
      if (childWs === parentWs) {
        throw new WorkspaceFactsError("link_cycle", "a workspace cannot be part of itself");
      }
      // The parent must not already be (transitively) part of the child.
      if (reachesUpward(parentWs, childWs)) {
        throw new WorkspaceFactsError(
          "link_cycle",
          `linking ${childWs} into ${parentWs} would create a cycle`
        );
      }
      const child = mutable(childWs);
      if (!child.partOf.includes(parentWs)) child.partOf.push(parentWs);
    },

    async unlink(childWs, parentWs, ctx) {
      requireOwner(childWs, ctx);
      requireOwner(parentWs, ctx);
      const child = mutable(childWs);
      child.partOf = child.partOf.filter((id) => id !== parentWs);
    },

    async relate(leftWs, rightWs, ctx) {
      requireOwner(leftWs, ctx);
      requireOwner(rightWs, ctx);
      if (leftWs === rightWs) {
        throw new WorkspaceFactsError("link_cycle", "a workspace cannot be related to itself");
      }
      requireRelatedCapacity(leftWs, read(leftWs).related, rightWs, read(rightWs).related);
      const left = mutable(leftWs);
      const right = mutable(rightWs);
      if (!left.related.includes(rightWs)) left.related.push(rightWs);
      if (!right.related.includes(leftWs)) right.related.push(leftWs);
    },

    async unrelate(leftWs, rightWs, ctx) {
      requireOwner(leftWs, ctx);
      requireOwner(rightWs, ctx);
      if (leftWs === rightWs) return;
      const left = mutable(leftWs);
      const right = mutable(rightWs);
      left.related = left.related.filter((id) => id !== rightWs);
      right.related = right.related.filter((id) => id !== leftWs);
    },

    async restoreRelated(leftWs, rightWs, ctx) {
      requireOwner(leftWs, ctx);
      requireOwner(rightWs, ctx);
      for (const ws of [leftWs, rightWs]) {
        if (!facts.has(ws)) {
          throw new WorkspaceFactsError("not_found", `workspace ${ws} is not registered`);
        }
      }
      if (leftWs === rightWs) {
        throw new WorkspaceFactsError("link_cycle", "a workspace cannot be related to itself");
      }
      const left = mutable(leftWs);
      const right = mutable(rightWs);
      if (!left.related.includes(rightWs)) left.related.push(rightWs);
      if (!right.related.includes(leftWs)) right.related.push(leftWs);
    },

    async children(ws, _ctx) {
      const out: string[] = [];
      for (const [id, value] of facts) {
        if (value.partOf.includes(ws)) out.push(id);
      }
      return out;
    },
  };
}
