// ---------------------------------------------------------------------------
// The fail-closed DocStore policy decorator (p2-interfaces §5, §5.2).
//
// The OSS host resolves ONE store per workspace and wraps it here for each
// caller. Every member of the DocStore seam gets an explicit decision in
// `POLICY_STORE_MEMBERS`, a `Record<keyof DocStore, …>`, and the decorated
// store is a FRESH object built from that table's keys only — so a member
// added to the seam later is a compile error here until someone decides it,
// and at run time an inner member the table does not name never rides along.
//
// Beside the per-member policy gate it carries the three checks the hosted
// path keeps inside its path pin (marker re-rating by target type,
// `not_author`, `not_addressee`; marker-gates.ts) WITHOUT the pin, the
// addressee sign-off door, and forced agent write stamps.
//
// Identity for every party check is `opts.callerIds` — the ids the host
// vouches for — and never the `principal` argument a write carries. For an
// agent caller that argument is REPLACED by `opts.writePrincipal`, and the
// author fields of every write body by `opts.writeStamp`.
//
// Hidden paths stay hidden: any path-taking member checks `read` at the path
// first and answers `not_found` when it is denied, so a caller never learns a
// path exists through a write's refusal.
//
// Phase 4 (p4-interfaces §9.2): a marker's `requires` holds against agents and
// members' tokens (`isAutomated`) — neither closes, reassigns, lowers or lifts
// one, records an approval while a held sign-off request is open, or drops one
// through save, rollback, remove or import. Nor may either bring in a sign-off
// as bytes: a save that adds one needs `approve`, and an import or rollback
// that would is refused, since both keep the author written in it. And no
// doc-store operation by anyone touches the workspace
// policy file (`draftmesh.policy.yml`; the owner's door is the policy route).
//
// This module must not import the cloud choke-point (drizzle/pg).
// ---------------------------------------------------------------------------

import {
  quoteUntrustedName,
  type Annotation,
  type PrincipalKind,
} from "@draftmesh/contracts";
import type {
  DocError,
  DocPrincipal,
  DocResult,
  DocStore,
  PatchMarkerBody,
} from "@draftmesh/engine/docs/doc-store";
import { introducedApprovals } from "@draftmesh/engine/docs/restamp-markers";
import { isPolicyFilePath } from "@draftmesh/engine/policy/policy-file";
import {
  DOC_ACTIONS,
  ROLE_CAPABILITY,
  type Action,
  type DocAction,
  type PolicyMarkerFacts,
} from "@draftmesh/engine/policy/types";
import { POLICY_FILE_OWNER_ONLY, type PolicyStoreOptions } from "./doc-access-types.js";
import { hasOpenRequestFor } from "./addressee-approval-store.js";
import {
  addMarkerAction,
  deniedVerdict,
  gateMarkerPatch,
  heldRequirements,
  humanRequiredRequestError,
  isAutomated,
  POLICY_DENIED_DETAIL,
  refusalFor,
  requirementsKept,
  settledByWrite,
  type RequirementMarker,
} from "./marker-gates.js";

/**
 * How one DocStore member is decided (documentation, and the key list the
 * decorator builds from).
 *
 *   gate     — the action evaluated: a `DocAction`; `by-marker-type` (the
 *              added marker's type picks it, `addMarkerAction`);
 *              `by-target-marker` (the stored target's type re-rates it,
 *              `gateMarkerPatch`); `descriptor` (an advisory value derived or
 *              forwarded, no call to gate); `never` (never set).
 *   at       — where it is evaluated: the call's `path`; the `workspace`
 *              (null path); `workspace+paths` (both); `none`.
 *   presence — `always` defined; `if-inner` only when the inner store has
 *              it; `conditional` on the policy (see the member); `never`.
 *   pathScoped — what a path-scoped caller (`policy.pathScoped`) gets:
 *              `filtered` (read-denied items dropped), `refused`, `absent`,
 *              or `same`.
 */
export interface PolicyMemberRule {
  readonly gate: DocAction | "by-marker-type" | "by-target-marker" | "descriptor" | "never";
  readonly at: "path" | "workspace" | "workspace+paths" | "none";
  readonly presence: "always" | "if-inner" | "conditional" | "never";
  readonly pathScoped: "filtered" | "refused" | "absent" | "same";
}

const rule = (
  gate: PolicyMemberRule["gate"],
  at: PolicyMemberRule["at"],
  presence: PolicyMemberRule["presence"],
  pathScoped: PolicyMemberRule["pathScoped"] = "same"
): PolicyMemberRule => ({ gate, at, presence, pathScoped });

/** §5.2 — every DocStore member and its decision. */
export const POLICY_STORE_MEMBERS: Readonly<Record<keyof DocStore, PolicyMemberRule>> = {
  list: rule("read", "workspace", "always", "filtered"),
  listAll: rule("read", "workspace", "if-inner", "filtered"),
  read: rule("read", "path", "always"),
  readVersion: rule("read", "path", "always"),
  history: rule("read", "path", "always"),
  versionIds: rule("read", "path", "if-inner"),
  readAssetBytes: rule("read", "path", "if-inner"),
  // Forwarded only for read-allowed paths; skipped silently otherwise.
  recordRead: rule("read", "path", "if-inner"),
  // Re-vouched for this store's own `read`, and only where reads do not
  // depend on the path (never for a path-scoped caller).
  sweepReads: rule("read", "workspace", "conditional", "absent"),
  queryMarkers: rule("read", "workspace", "always", "filtered"),
  save: rule("edit", "path", "always"),
  rollback: rule("rollback", "path", "always"),
  addMarker: rule("by-marker-type", "path", "always"),
  patchMarker: rule("by-target-marker", "path", "always"),
  decideSuggestion: rule("decide", "path", "always"),
  // `approve` allowed, or the caller is the addressee of an open request.
  recordApproval: rule("approve", "path", "always"),
  // Refused when path-scoped: a rename rewrites links in referrers anywhere in
  // the workspace and reports them, hidden documents included.
  rename: rule("rename", "workspace+paths", "always", "refused"),
  // Always defined: an absent optional member reads as "unsupported", not "no".
  remove: rule("delete", "path", "always"),
  restoreDeleted: rule("restore", "path", "if-inner"),
  listDeleted: rule("restore", "workspace", "if-inner", "filtered"),
  exportSnapshot: rule("export", "workspace", "if-inner", "refused"),
  recordWorkspaceExport: rule("export", "workspace", "if-inner", "refused"),
  importFiles: rule("import", "workspace", "if-inner", "refused"),
  exportRefusal: rule("descriptor", "none", "if-inner"),
  importRefusal: rule("descriptor", "none", "if-inner"),
  deletedListRefusal: rule("descriptor", "none", "if-inner"),
  supportsScopedWrites: rule("descriptor", "none", "if-inner"),
  // ROLE_CAPABILITY of the caller's role, when below `edit`.
  grantCapability: rule("descriptor", "workspace", "conditional"),
  // `delete` allowed at the workspace and the inner store says so.
  deleteAllowed: rule("descriptor", "workspace", "conditional"),
  // "restore" only when `restore` is allowed and the inner store says so.
  deletedFiles: rule("descriptor", "workspace", "conditional"),
  // Only when `edit` is allowed at the workspace and the inner store says so.
  imageUploadAllowed: rule("descriptor", "workspace", "conditional"),
  approvalCapability: rule("never", "none", "never"),
  accessSource: rule("never", "none", "never"),
  roleAdmitted: rule("never", "none", "never"),
};

/** Why an agent's or a token's import is refused when a file carries a sign-off the document does not hold. */
const importedSignOffDetail = (path: string): string =>
  `${quoteUntrustedName(path)} contains sign-offs. Only a person signed in to DraftMesh can import recorded sign-offs.`;

/** Why an agent's or a token's rollback is refused when it would bring back a sign-off the document no longer holds. */
const REVIVED_SIGN_OFF_DETAIL =
  "That version holds a sign-off this document no longer has. Only a person signed in to DraftMesh can restore it.";

type Refused = { ok: false; error: DocError };
const fail = (error: DocError): Refused => ({ ok: false, error });

/** One builder per member; `undefined` = the member is absent on the result. */
type MemberBuilders = { [K in keyof DocStore]-?: () => DocStore[K] | undefined };

interface AuthorFields {
  author?: string | null;
  principalKind?: PrincipalKind;
  principalId?: string;
}

/**
 * Wrap `store` so every operation is decided by `opts.policy` for
 * `opts.caller`. Anything not provably allowed refuses.
 */
export function decorateStoreWithPolicy(store: DocStore, opts: PolicyStoreOptions): DocStore {
  const inner = store;
  const { caller, callerIds, policy, writePrincipal, writeStamp } = opts;
  const scoped = policy.pathScoped(caller);
  /** An agent, or a member's token: neither can make a decision a person must make. */
  const automated = isAutomated(caller);
  /** Path rules never narrow what a token reads, so only an agent's reads are filtered. */
  const readScoped = scoped && caller.kind === "agent";
  /** Whether a path rule may hold back `action` somewhere, for an act that cannot be judged path by path. */
  const holdsBack = (action: Action): boolean =>
    caller.kind === "agent" ? scoped : policy.pathScoped(caller, action);

  const denied = (action: Action, path: string | null, marker?: PolicyMarkerFacts) =>
    deniedVerdict(policy, caller, action, path, marker);
  const allowed = (action: Action, path: string | null): boolean => denied(action, path) === null;

  /** Gate `action` where it stands (a read-class denial answers not_found). */
  const gate = (action: Action, path: string | null, marker?: PolicyMarkerFacts): DocError | null => {
    const verdict = denied(action, path, marker);
    return verdict === null ? null : refusalFor(verdict, action, caller);
  };
  /** Gate a path-taking op: the path must be readable (else not_found), then `action`. */
  const gatePath = (action: Action, path: string, marker?: PolicyMarkerFacts): DocError | null => {
    if (action !== "read") {
      const hidden = gate("read", path);
      if (hidden !== null) return hidden;
    }
    return gate(action, path, marker);
  };
  const refusedWhenScoped: DocError = { code: "forbidden", detail: POLICY_DENIED_DETAIL };

  /** The policy file is never a doc-store path, for anyone: the owner's door is the policy route. */
  const guardPolicyPath = (...paths: string[]): DocError | null =>
    paths.some((p) => typeof p === "string" && isPolicyFilePath(p))
      ? { code: "forbidden", detail: POLICY_FILE_OWNER_ONLY }
      : null;
  /** The commit author of rollback / rename / remove / restoreDeleted. */
  const acting = (p?: DocPrincipal): DocPrincipal | undefined => opts.actingPrincipal ?? p;
  /**
   * The markers of the CURRENT doc at `path`, for an agent's integrity check:
   * `[]` when absent or binary. Any other read failure is returned — an agent
   * write never proceeds unverified. TOCTOU: a write that carries a base is
   * caught by the inner store's own CAS if the doc moves after this read.
   */
  const markersAt = async (path: string): Promise<DocResult<readonly Annotation[]>> => {
    const current = await inner.read(path);
    if (!current.ok) return current.error.code === "not_found" ? { ok: true, value: [] } : fail(current.error);
    return { ok: true, value: current.value.encoding === "text" ? current.value.markers : [] };
  };
  /** Agents: the refusal while an open sign-off request at `path` holds a requirement (or the read failed). */
  const heldApprovalRequest = async (path: string): Promise<DocError | null> => {
    const current = await markersAt(path);
    if (!current.ok) return current.error;
    const held = heldRequirements(current.value).filter((m) => m.type === "approval_request");
    return held[0] === undefined ? null : requestRefusal("approve", held[0]);
  };
  /** An agent may not do `action` to a request that holds a requirement. */
  const requestRefusal = (action: string, marker: RequirementMarker): DocError =>
    humanRequiredRequestError(action, marker, caller);
  /**
   * Automated callers: what a whole-content write may not do to the decisions in a document. The
   * store asks it under its write lock, about the exact bytes it would commit.
   */
  const guard =
    (action: "edit" | "rollback" | "import"): NonNullable<DocPrincipal["writeGuard"]> =>
    (path, before, after) => {
      // Every held requirement stays: same id, type, open, no lower, same addressee — and a
      // resolved request's no lower, for the day a person reopens it.
      const lost = requirementsKept(before, after);
      if (lost !== null) return requestRefusal(action, lost);
      if (introducedApprovals(before, after).length > 0) {
        // Rollback and import keep the author written in the bytes, so a sign-off they bring would
        // stand in that person's name.
        if (action === "rollback") return { code: "forbidden", detail: REVIVED_SIGN_OFF_DETAIL };
        if (action === "import") return { code: "forbidden", detail: importedSignOffDetail(path) };
        // A saved one takes the writer's stamp: a sign-off like any other.
        const refusal = gate("approve", path, { type: "approval" });
        if (refusal !== null) return refusal;
        const held = heldRequirements(before).find((m) => m.type === "approval_request");
        if (held !== undefined) return requestRefusal("approve", held);
      }
      return settledByWrite({ before, after, path, caller, callerIds, policy });
    };
  /** Automated callers: the refusal where a rule leaves edits to a person, for an act that changes text by another name. */
  const editNeedsPerson = (path: string | null): DocError | null => {
    const verdict = automated ? denied("edit", path) : null;
    return verdict?.decision === "human_required" ? refusalFor(verdict, "edit", caller) : null;
  };
  const guardedBy = (action: "edit" | "rollback" | "import", principal: DocPrincipal): DocPrincipal =>
    automated ? { ...principal, writeGuard: guard(action) } : principal;

  /** The principal a write is attributed to: the agent's, never the request's. */
  const writer = (principal: DocPrincipal): DocPrincipal => writePrincipal ?? principal;
  /** Force the agent stamp over whatever author fields the request carried. */
  const stamped = <T extends AuthorFields>(body: T): T =>
    writeStamp === undefined
      ? body
      : {
          ...body,
          author: writeStamp.author,
          principalKind: writeStamp.principalKind,
          principalId: writeStamp.principalId,
        };
  const stampedPatch = (input: PatchMarkerBody): PatchMarkerBody =>
    writeStamp === undefined || input.addReply === undefined
      ? input
      : { ...input, addReply: stamped(input.addReply) };

  // Named so `sweepReads` can vouch for exactly this function.
  const read: DocStore["read"] = async (path, readOpts) => {
    const refusal = gate("read", path);
    if (refusal !== null) return fail(refusal);
    return inner.read(path, readOpts);
  };

  const listAll = inner.listAll;
  const recordRead = inner.recordRead;
  const versionIds = inner.versionIds;
  const readAssetBytes = inner.readAssetBytes;
  const innerRemove = inner.remove;
  const restoreDeleted = inner.restoreDeleted;
  const listDeleted = inner.listDeleted;
  const exportSnapshot = inner.exportSnapshot;
  const recordWorkspaceExport = inner.recordWorkspaceExport;
  const importFiles = inner.importFiles;
  const seam = inner.sweepReads;

  const builders: MemberBuilders = {
    list: () => async (query) => {
      const refusal = gate("read", null);
      if (refusal !== null) return fail(refusal);
      const page = await inner.list(query);
      if (!readScoped || !page.ok) return page;
      return {
        ok: true,
        value: { ...page.value, docs: page.value.docs.filter((d) => allowed("read", d.path)) },
      };
    },
    listAll: () =>
      listAll === undefined
        ? undefined
        : async () => {
            const refusal = gate("read", null);
            if (refusal !== null) return fail(refusal);
            const rows = await listAll.call(inner);
            if (!readScoped || !rows.ok) return rows;
            return { ok: true, value: rows.value.filter((d) => allowed("read", d.path)) };
          },
    read: () => read,
    recordRead: () =>
      recordRead === undefined
        ? undefined
        : async (path, versionId) => {
            if (allowed("read", path)) await recordRead.call(inner, path, versionId);
          },
    sweepReads: () =>
      !readScoped && seam !== undefined && seam.readsAs === inner.read && allowed("read", null)
        ? { readsAs: read, open: () => seam.open() }
        : undefined,
    readVersion: () => async (path, versionId) => {
      const refusal = gate("read", path);
      if (refusal !== null) return fail(refusal);
      return inner.readVersion(path, versionId);
    },
    history: () => async (path, query) => {
      const refusal = gate("read", path);
      if (refusal !== null) return fail(refusal);
      return inner.history(path, query);
    },
    versionIds: () =>
      versionIds === undefined
        ? undefined
        : async (path, idsOpts) => {
            const refusal = gate("read", path);
            if (refusal !== null) return fail(refusal);
            return versionIds.call(inner, path, idsOpts);
          },
    readAssetBytes: () =>
      readAssetBytes === undefined
        ? undefined
        : async (path) => {
            const refusal = gate("read", path);
            if (refusal !== null) return fail(refusal);
            return readAssetBytes.call(inner, path);
          },
    queryMarkers: () => async (query, principal, queryOpts) => {
      const refusal = gate("read", null);
      if (refusal !== null) return fail(refusal);
      const page = await inner.queryMarkers(query, writer(principal), queryOpts);
      if (!readScoped || !page.ok) return page;
      return {
        ok: true,
        value: { ...page.value, items: page.value.items.filter((i) => allowed("read", i.docPath)) },
      };
    },
    save: () => async (path, body, principal) => {
      const guarded = guardPolicyPath(path);
      if (guarded !== null) return fail(guarded);
      const refusal = gatePath("edit", path);
      if (refusal !== null) return fail(refusal);
      if (automated && typeof body.content !== "string") {
        const current = await markersAt(path);
        if (!current.ok) return fail(current.error);
        const held = heldRequirements(current.value);
        if (held[0] !== undefined) return fail(requestRefusal("edit", held[0]));
      }
      return inner.save(path, stamped(body), guardedBy("edit", writer(principal)));
    },
    rollback: () => async (path, versionId, principal) => {
      const guarded = guardPolicyPath(path);
      if (guarded !== null) return fail(guarded);
      const refusal = gatePath("rollback", path) ?? editNeedsPerson(path);
      if (refusal !== null) return fail(refusal);
      const actor = acting(principal);
      // Without a principal there is nothing to carry the guard.
      if (automated && actor === undefined) return fail(refusedWhenScoped);
      return inner.rollback(path, versionId, actor === undefined ? undefined : guardedBy("rollback", actor));
    },
    addMarker: () => async (path, input, principal, scope) => {
      const guarded = guardPolicyPath(path);
      if (guarded !== null) return fail(guarded);
      // `input.type` is a wire value: an unknown one rates `edit` (fail closed).
      const refusal = gatePath(addMarkerAction(input.type), path, { type: input.type });
      if (refusal !== null) return fail(refusal);
      // An agent may add `requires` (raising is allowed). A sign-off written as
      // a raw `approval` marker is held to recordApproval's request check, so
      // this door can never bypass it.
      if (automated && input.type === "approval") {
        const held = await heldApprovalRequest(path);
        if (held !== null) return fail(held);
      }
      // `scope` forwarded unchanged: a section-scoped caller wraps outside.
      return inner.addMarker(path, stamped(input), writer(principal), scope);
    },
    patchMarker: () => async (path, markerId, input, principal) => {
      const guarded = guardPolicyPath(path);
      if (guarded !== null) return fail(guarded);
      // Every patch is at least commentary.
      const floor = gatePath("comment", path);
      if (floor !== null) return fail(floor);
      // Re-rate against the STORED target. Target absent or read failure:
      // delegate — the inner store answers with its own semantics, and there
      // is nothing to escalate on.
      const current = await inner.read(path);
      if (current.ok && current.value.encoding === "text") {
        const target = current.value.markers.find((m) => m.id === markerId);
        if (target !== undefined) {
          const refusal = gateMarkerPatch({ target, input, path, caller, callerIds, policy });
          if (refusal !== null) return fail(refusal);
        }
      }
      return inner.patchMarker(path, markerId, stampedPatch(input), writer(principal));
    },
    decideSuggestion: () => async (path, markerId, input, principal) => {
      const guarded = guardPolicyPath(path);
      if (guarded !== null) return fail(guarded);
      const refusal =
        gatePath("decide", path, { type: "suggestion" }) ?? (input.action === "reject" ? null : editNeedsPerson(path));
      if (refusal !== null) return fail(refusal);
      return inner.decideSuggestion(path, markerId, stamped(input), guardedBy("edit", writer(principal)));
    },
    recordApproval: () => async (path, input, principal) => {
      const guarded = guardPolicyPath(path);
      if (guarded !== null) return fail(guarded);
      const hidden = gate("read", path);
      if (hidden !== null) return fail(hidden);
      // Both admitting doors (the rule/role allow and the addressee door) end
      // here: no agent records a sign-off while a held sign-off request is open.
      const forward = async () => {
        if (automated) {
          const held = await heldApprovalRequest(path);
          if (held !== null) return fail(held);
        }
        return inner.recordApproval(path, input, opts.tokenPrincipal ?? writer(principal));
      };
      const verdict = denied("approve", path, { type: "approval" });
      if (verdict === null) return forward();
      // A rule that wants a person is not lifted by being asked.
      if (verdict.decision === "human_required") return fail(refusalFor(verdict, "approve", caller));
      const refused: DocError = {
        code: "forbidden",
        reason: "capability_too_low",
        capability: ROLE_CAPABILITY[verdict.role],
        required: "edit",
      };
      // The addressee door opens only for a role that may comment at the path
      // (a commenter member, a reviewer agent or above) — the rule `signOff:
      // "when_asked"` reports. A reader is read-only whoever addresses it.
      if (denied("comment", path) !== null) return fail(refused);
      // The addressee door: an open sign-off request, created by someone else,
      // addressed BY ID to one of the host-vouched caller ids.
      const current = await inner.read(path);
      if (!current.ok) return fail(current.error);
      if (
        current.value.encoding === "text" &&
        hasOpenRequestFor(current.value.markers, { principalId: callerIds[0] ?? "" }, callerIds)
      ) {
        return forward();
      }
      return fail(refused);
    },
    rename: () => async (input, principal) => {
      const guarded = guardPolicyPath(input.from, input.to);
      if (guarded !== null) return fail(guarded);
      if (readScoped) return fail(refusedWhenScoped);
      if (automated && caller.kind === "member") {
        // A token's rename: it edits any document that links here, and it must not carry a document
        // out from under a rule to do there what the rule holds back.
        const moves = DOC_ACTIONS.some(
          (a) => policy.evaluate(caller, a, input.from) !== policy.evaluate(caller, a, input.to)
        );
        if (moves || holdsBack("rename") || holdsBack("edit")) return fail(refusedWhenScoped);
      }
      for (const path of [input.from, input.to]) {
        const hidden = gate("read", path);
        if (hidden !== null) return fail(hidden);
      }
      for (const path of [null, input.from, input.to]) {
        const refusal = gate("rename", path);
        if (refusal !== null) return fail(refusal);
      }
      if (automated) {
        // It rewrites links in other documents.
        const edit = editNeedsPerson(null);
        if (edit !== null) return fail(edit);
      }
      return inner.rename(input, acting(principal));
    },
    remove: () => async (path, baseVersionId, principal) => {
      const guarded = guardPolicyPath(path);
      if (guarded !== null) return fail(guarded);
      const refusal = gatePath("delete", path);
      if (refusal !== null) return fail(refusal);
      if (innerRemove === undefined) return fail({ code: "not_found" });
      if (automated) {
        const current = await markersAt(path);
        if (!current.ok) return fail(current.error);
        const held = heldRequirements(current.value);
        if (held[0] !== undefined) return fail(requestRefusal("delete", held[0]));
      }
      return innerRemove.call(inner, path, baseVersionId, acting(principal));
    },
    restoreDeleted: () =>
      restoreDeleted === undefined
        ? undefined
        : async (path, principal) => {
            const guarded = guardPolicyPath(path);
            if (guarded !== null) return fail(guarded);
            const refusal = gatePath("restore", path);
            if (refusal !== null) return fail(refusal);
            return restoreDeleted.call(inner, path, acting(principal));
          },
    listDeleted: () =>
      listDeleted === undefined
        ? undefined
        : async (query) => {
            const refusal = gate("restore", null);
            if (refusal !== null) return fail(refusal);
            const page = await listDeleted.call(inner, query);
            if (!readScoped || !page.ok) return page;
            return {
              ok: true,
              value: { ...page.value, items: page.value.items.filter((i) => allowed("read", i.path)) },
            };
          },
    exportSnapshot: () =>
      exportSnapshot === undefined
        ? undefined
        : async (versionId) => {
            if (holdsBack("export")) return fail(refusedWhenScoped);
            const refusal = gate("export", null);
            if (refusal !== null) return fail(refusal);
            return exportSnapshot.call(inner, versionId);
          },
    recordWorkspaceExport: () =>
      recordWorkspaceExport === undefined
        ? undefined
        : async (input) => {
            // Throwing refuses the export (the route's audit rule).
            if (holdsBack("export") || !allowed("export", null)) {
              throw new Error("workspace export refused by this server's policy");
            }
            await recordWorkspaceExport.call(inner, input);
          },
    importFiles: () =>
      importFiles === undefined
        ? undefined
        : async (input, principal) => {
            const files = Array.isArray(input?.files) ? input.files : [];
            const guarded = guardPolicyPath(...files.map((f) => f.path));
            if (guarded !== null) return fail(guarded);
            if (readScoped) return fail(refusedWhenScoped);
            const refusal = gate("import", null);
            if (refusal !== null) return fail(refusal);
            if (automated) {
              // An import overwrites documents, so each path answers for itself.
              for (const file of files) {
                const refused = gate("import", file.path);
                if (refused !== null) return fail(refused);
                // A rule on `edit` holds here too; a role that lacks it may still be allowed to import.
                const edit = denied("edit", file.path);
                if (edit !== null && edit.source !== "role") return fail(refusalFor(edit, "edit", caller));
              }
            }
            // After the gate, so a refused caller never learns from the answer
            // which paths hold a requirement.
            if (automated) {
              for (const file of files) {
                const current = await markersAt(file.path);
                if (!current.ok) return fail(current.error);
                const held = heldRequirements(current.value);
                if (held[0] !== undefined) return fail(requestRefusal("import", held[0]));
              }
            }
            return importFiles.call(inner, input, guardedBy("import", opts.tokenPrincipal ?? writer(principal)));
          },
    exportRefusal: () => inner.exportRefusal,
    importRefusal: () => inner.importRefusal,
    deletedListRefusal: () => inner.deletedListRefusal,
    supportsScopedWrites: () => inner.supportsScopedWrites,
    grantCapability: () => {
      const capability = ROLE_CAPABILITY[policy.explain(caller, "read", null).role];
      return capability === "edit" ? undefined : capability;
    },
    deleteAllowed: () =>
      allowed("delete", null) && inner.deleteAllowed === true ? true : undefined,
    deletedFiles: () =>
      allowed("restore", null) && inner.deletedFiles === "restore" ? "restore" : undefined,
    imageUploadAllowed: () =>
      allowed("edit", null) && inner.imageUploadAllowed === true ? true : undefined,
    approvalCapability: () => undefined,
    accessSource: () => undefined,
    roleAdmitted: () => undefined,
  };

  // A FRESH literal from the table's keys only: an inner member the table
  // does not name never reaches the result, and no member is set to
  // `undefined` (an absent member must stay absent to `in` / Object.keys).
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(POLICY_STORE_MEMBERS) as (keyof DocStore)[]) {
    const value = builders[key]();
    if (value !== undefined) out[key] = value;
  }
  return out as unknown as DocStore;
}
