// ---------------------------------------------------------------------------
// Marker gates for the OSS policy store (p2-interfaces §5, §5.1).
//
// The three checks the hosted service ran inside its document-scoped store:
// re-rating a marker patch by its TARGET's type, `not_author` (a marker's
// payload is its author's words)
// and `not_addressee` (closing or re-addressing an addressed thread is its
// parties' act). Here they run against the caller's ROLE through the policy
// evaluator instead of a grant capability, and without any path pin.
//
// Identity for every party check is the host-vouched `callerIds`, never the
// `principal` a write carries: a door may stamp a declared name there.
//
// Phase 4 (p4-interfaces §9): a marker's `requires` — the request's own
// human requirement — is judged before those checks, and every refusal that
// wants a person answers the `human_required` error with its facts.
//
// This module must not import the cloud choke-point (drizzle/pg): the patch
// rating comes from its engine home.
// ---------------------------------------------------------------------------

import {
  humanRequiredDetail,
  markerTypeTakesRequirement,
  normalizeRequirement,
  quoteUntrustedName,
  requirementRank,
  type Annotation,
  type Capability,
  type HumanMemberRole,
  type HumanRequiredFacts,
  type MarkerRequirement,
  type MarkerType,
  type PrincipalRef,
} from "@draftmesh/contracts";
import type { DocError, PatchMarkerBody } from "@draftmesh/engine/docs/doc-store";
import {
  ACTION_REQUIRED_CAPABILITY,
  HUMAN_ROLES,
  ROLE_CAPABILITY,
  ROLE_DEFAULTS,
  type Action,
  type DocAction,
  type PolicyEvaluator,
  type PolicyMarkerFacts,
  type PolicyPrincipal,
  type PolicyVerdict,
} from "@draftmesh/engine/policy/types";
import { POLICY_FILE_PATH } from "@draftmesh/engine/policy/policy-file";
import { requiredCapabilityForMarkerPatch } from "@draftmesh/engine/docs/marker-patch-rating";
import {
  closeRightAdmitsCaller,
  isAddressedThread,
  refNamesCaller,
} from "@draftmesh/engine/docs/addressee-decide-right";

/** §5.1: the detail a rule or floor denial carries. */
export const POLICY_DENIED_DETAIL = "Denied by this server's policy.";

// ---------------------------------------------------------------------------
// Phase 4 (p4-interfaces §9.1): marker requirements and the `human_required`
// refusal.
// ---------------------------------------------------------------------------

/** An open question / approval_request whose (normalized) `requires` holds. */
export interface RequirementMarker {
  id: string;
  requires: MarkerRequirement;
  assignedTo?: PrincipalRef;
  type: MarkerType;
}

/** A caller that cannot stand for a person: an agent, or a member's token (its holder may be a program). */
export function isAutomated(caller: PolicyPrincipal): boolean {
  return caller.kind === "agent" || caller.viaToken !== undefined;
}

/** The requirement a stored marker HOLDS: open, of a requirement-taking type, `requires` set (fail closed). */
function heldRequirementOf(marker: Annotation): MarkerRequirement | undefined {
  if (marker.status !== "open" || !markerTypeTakesRequirement(marker.type)) return undefined;
  return normalizeRequirement(marker.requires);
}

function requirementMarker(marker: Annotation, requires: MarkerRequirement): RequirementMarker {
  return {
    id: marker.id,
    requires,
    type: marker.type,
    ...(marker.assignedTo !== undefined ? { assignedTo: marker.assignedTo } : {}),
  };
}

/** Open question/approval_request markers whose normalized `requires` is defined. */
export function heldRequirements(markers: readonly Annotation[]): RequirementMarker[] {
  const held: RequirementMarker[] = [];
  for (const marker of markers) {
    const requires = heldRequirementOf(marker);
    if (requires !== undefined) held.push(requirementMarker(marker, requires));
  }
  return held;
}

/**
 * Every question/approval_request whose normalized `requires` is defined,
 * WHATEVER its status: a resolved request keeps its requirement for the day a
 * person reopens it, so an agent may not lower or lift it meanwhile.
 */
export function storedRequirements(markers: readonly Annotation[]): RequirementMarker[] {
  const stored: RequirementMarker[] = [];
  for (const marker of markers) {
    const requires = storedRequirementOf(marker);
    if (requires !== undefined) stored.push(requirementMarker(marker, requires));
  }
  return stored;
}

/** The requirement a stored marker carries, open or not (fail closed). */
function storedRequirementOf(marker: Annotation): MarkerRequirement | undefined {
  return markerTypeTakesRequirement(marker.type) ? normalizeRequirement(marker.requires) : undefined;
}

/**
 * The first requirement of `before` that `after` loses. A HELD (open) one is
 * lost by a missing id, a changed type, a status not open, a lower
 * requirementRank, or (addressee) a different assignedTo.principalId. A
 * requirement on a request that is NOT open is lost by a changed type, a
 * lower requirementRank or a different addressee; its status may change and
 * the resolved thread may be deleted. `null` = all kept.
 *
 * Fail closed on duplicated ids: EVERY `after` marker carrying a held id must
 * keep it, so a resolved copy written beside the original cannot shadow it.
 */
export function requirementsKept(
  before: readonly Annotation[],
  after: readonly Annotation[]
): RequirementMarker | null {
  for (const marker of before) {
    const requires = storedRequirementOf(marker);
    if (requires === undefined) continue;
    const held = requirementMarker(marker, requires);
    const open = marker.status === "open";
    const copies = after.filter((m) => m.id === held.id);
    if (copies.length === 0 && open) return held;
    for (const copy of copies) {
      if (copy.type !== held.type || (open && copy.status !== "open")) return held;
      const next = normalizeRequirement(copy.requires);
      if (requirementRank(next) < requirementRank(held.requires)) return held;
      if (
        held.requires === "addressee" &&
        copy.assignedTo?.principalId !== held.assignedTo?.principalId
      ) {
        return held;
      }
    }
  }
  return null;
}

/** What tells one marker from another across a write; an id read from the offset moves with the text. */
const settleKey = (m: Annotation): string =>
  /^(legacy|mdredline)-\d+$/.test(m.id) ? `raw:${JSON.stringify([m.type, m.payload])}` : `id:${m.id}`;

/** Who a thread is put to: what decides whose it is to close. */
const addressing = (m: Annotation): string => JSON.stringify([m.assignedTo ?? null, m.mentions ?? null]);

/**
 * The refusal when a whole-content write by an agent or a token would settle, without the act itself,
 * what a rule leaves to a person: closing, reassigning or dropping an addressed thread (`answer`), or
 * closing or dropping someone's open suggestion (`decide`). `null` = nothing of the kind.
 */
export function settledByWrite(args: {
  before: readonly Annotation[];
  after: readonly Annotation[];
  path: string;
  caller: PolicyPrincipal;
  callerIds: readonly string[];
  policy: PolicyEvaluator;
}): DocError | null {
  const { before, after, path, caller, callerIds, policy } = args;
  const party = { principalId: "", aliases: callerIds };
  for (const marker of before) {
    if (marker.status !== "open") continue;
    const suggestion = marker.type === "suggestion";
    if (!suggestion && !isAddressedThread(marker)) continue;
    // Kept = still open under its author's name and to the same people, as often as it was, with no
    // new copy of its id in any other state. A copy the writer added carries the writer's stamp, and a
    // changed address could make the thread nobody's, or the writer's, to close.
    const same = (m: Annotation): boolean => settleKey(m) === settleKey(marker);
    const unchanged = (m: Annotation): boolean =>
      same(m) &&
      m.type === marker.type &&
      m.status === "open" &&
      m.principalId === marker.principalId &&
      (suggestion || addressing(m) === addressing(marker));
    const other = (m: Annotation): boolean => same(m) && !unchanged(m);
    const kept =
      after.filter(unchanged).length >= before.filter(unchanged).length &&
      after.filter(other).length <= before.filter(other).length;
    if (kept) continue;
    // An agent may withdraw its own suggestion and close a thread it is a party to.
    if (
      caller.kind === "agent" &&
      (suggestion ? refNamesCaller(marker, party) : closeRightAdmitsCaller(marker, party))
    ) {
      continue;
    }
    const action = suggestion ? "decide" : "answer";
    const verdict = deniedVerdict(policy, caller, action, path, { type: marker.type });
    if (verdict?.decision === "human_required") return refusalFor(verdict, action, caller, { readHides: false });
  }
  return null;
}

const MAX_POLICY_ERROR_CHARS = 300;

/** Member roles whose defaults allow `action` (owner first); "edit" for lift_requirement or an unknown action. */
function rolesFor(action: string): HumanMemberRole[] {
  const known = action !== "lift_requirement" && Object.hasOwn(ROLE_DEFAULTS.owner, action);
  const a = (known ? action : "edit") as Action;
  return HUMAN_ROLES.filter((r) => ROLE_DEFAULTS[r][a] === "allow");
}

export function humanRequiredFactsFor(args: {
  source: "request" | "rule" | "policy_invalid";
  action: string;
  verdict?: PolicyVerdict;
  marker?: RequirementMarker;
  caller?: PolicyPrincipal;
}): HumanRequiredFacts {
  const { source, action, verdict, marker, caller } = args;
  const facts: HumanRequiredFacts = { source, action, roles: rolesFor(action) };
  if (marker !== undefined) {
    facts.markerId = marker.id;
    facts.requires = marker.requires;
    const principalId = marker.assignedTo?.principalId;
    if (principalId !== undefined && principalId !== "") {
      facts.addressee = { name: marker.assignedTo?.name ?? "", principalId };
    }
  }
  if (source === "rule") {
    if (verdict?.ruleIndex !== undefined) facts.ruleIndex = verdict.ruleIndex;
    facts.policyPath = POLICY_FILE_PATH;
  }
  if (source === "policy_invalid") {
    facts.policyPath = POLICY_FILE_PATH;
    if (verdict?.policyError !== undefined) {
      facts.policyError = verdict.policyError.slice(0, MAX_POLICY_ERROR_CHARS);
    }
  }
  if (caller?.kind === "member" && isAutomated(caller)) facts.viaToken = true;
  return facts;
}

/**
 * The `human_required` error. `markerType` is the type of the request the
 * facts name, so the detail calls it a question or a sign-off request by what
 * it IS, not by the action refused.
 */
export function humanRequiredError(facts: HumanRequiredFacts, markerType?: MarkerType): DocError {
  return {
    code: "human_required",
    detail: humanRequiredDetail(facts, markerType !== undefined ? { markerType } : undefined),
    humanRequired: facts,
  };
}

/** The `human_required` error of a request's own requirement (source "request"). */
export function humanRequiredRequestError(
  action: string,
  marker: RequirementMarker,
  caller: PolicyPrincipal
): DocError {
  return humanRequiredError(humanRequiredFactsFor({ source: "request", action, marker, caller }), marker.type);
}

/** The `human_required` facts source a verdict maps to. */
function factsSource(verdict: PolicyVerdict): HumanRequiredFacts["source"] {
  switch (verdict.source) {
    case "marker":
      return "request";
    case "invalid_policy":
      return "policy_invalid";
    default:
      return "rule";
  }
}

/** A member who is not a party to an `addressee` requirement tried to close or re-address it. */
function notAddressee(name: string | undefined): DocError {
  const who = name !== undefined && name.trim() !== "" ? quoteUntrustedName(name) : "its addressee";
  return { code: "forbidden", reason: "not_addressee", detail: `Only ${who} can close this request.` };
}

/**
 * The error a refused doc action answers (§5.1, p4 §9.1).
 *
 *   - read-class (`read`, or `readHides: true`) → `not_found`, never
 *     confirming a hidden path;
 *   - `human_required` → `human_required` with the facts of who may act;
 *   - denied by a marker requirement (a member not party to an `addressee`
 *     request) → `forbidden` / `not_addressee`;
 *   - denied by a role default → `forbidden` / `capability_too_low`, naming the
 *     role's capability and the capability the action needs;
 *   - denied by a rule or the floor → `forbidden` with the policy detail.
 *
 * Fail closed: a verdict that says `allow` reaching here is still a refusal
 * (the generic policy shape) — a caller asks for a refusal only once it has
 * decided not to proceed.
 */
export function refusalFor(
  verdict: PolicyVerdict,
  action: Action,
  caller: PolicyPrincipal,
  opts?: { readHides?: boolean; marker?: RequirementMarker }
): DocError {
  const hides = opts?.readHides ?? action === "read";
  if (hides) return { code: "not_found" };
  if (verdict.decision === "human_required") {
    return humanRequiredError(
      humanRequiredFactsFor({
        source: factsSource(verdict),
        action,
        verdict,
        caller,
        ...(opts?.marker !== undefined ? { marker: opts.marker } : {}),
      }),
      opts?.marker?.type
    );
  }
  if (verdict.decision === "deny" && verdict.source === "marker") {
    return notAddressee(opts?.marker?.assignedTo?.name);
  }
  if (verdict.decision === "deny" && verdict.source === "role") {
    return {
      code: "forbidden",
      reason: "capability_too_low",
      capability: ROLE_CAPABILITY[verdict.role],
      required: ACTION_REQUIRED_CAPABILITY[action],
    };
  }
  return { code: "forbidden", detail: POLICY_DENIED_DETAIL };
}

/** The doc action a marker capability rung corresponds to. */
export function capabilityAction(c: Capability): DocAction {
  switch (c) {
    case "comment":
      return "comment";
    case "suggest":
      return "suggest";
    case "edit":
      return "edit";
    case "view":
      return "read";
    default: {
      const unreachable: never = c;
      void unreachable;
      return "edit";
    }
  }
}

/** The action adding a marker of `type` needs. An unknown type fails closed at `edit`. */
export function addMarkerAction(type: MarkerType): DocAction {
  switch (type) {
    case "comment":
    case "question":
    case "answer":
    case "approval_request":
      return "comment";
    case "suggestion":
      return "suggest";
    case "approval":
      return "approve";
    default: {
      const unreachable: never = type;
      void unreachable;
      return "edit";
    }
  }
}

/**
 * Evaluate `action` for `caller`: `null` when allowed, else the verdict that
 * shapes the refusal. The evaluator's `evaluate` is the authority; `explain`
 * only says why, so its decision is overwritten with the authoritative one.
 */
export function deniedVerdict(
  policy: PolicyEvaluator,
  caller: PolicyPrincipal,
  action: Action,
  path: string | null,
  marker?: PolicyMarkerFacts
): PolicyVerdict | null {
  const decision = policy.evaluate(caller, action, path, marker);
  if (decision === "allow") return null;
  return { ...policy.explain(caller, action, path, marker), decision };
}

/**
 * Gate a marker PATCH against the STORED target, rated by the caller's role
 * (the hosted service rated it by a grant capability). `null` = proceed.
 */
export function gateMarkerPatch(args: {
  target: Annotation;
  input: PatchMarkerBody;
  path: string;
  caller: PolicyPrincipal;
  callerIds: readonly string[];
  policy: PolicyEvaluator;
}): DocError | null {
  const { target, input, path, caller, callerIds, policy } = args;
  const isParty = (id: string | undefined): boolean => id !== undefined && id !== "" && callerIds.includes(id);
  const isCreator = isParty(target.principalId);
  const callerIsParty = isCreator || isParty(target.assignedTo?.principalId);
  // held = the requirement the target holds now (open, normalized; a resolved
  // request holds nothing); next = after this patch (`requires: null` lifts,
  // absent keeps, a value replaces — fail closed).
  const held = heldRequirementOf(target);
  const next: MarkerRequirement | undefined =
    input.requires === undefined
      ? held
      : input.requires === null
        ? undefined
        : normalizeRequirement(input.requires);
  // The evaluator judges the patch against the POST-patch requirement, so a
  // member's close after a lowering they were entitled to make is judged by
  // what they lowered it to.
  const marker: PolicyMarkerFacts = {
    type: target.type,
    ...(next !== undefined ? { requires: next } : {}),
    callerIsParty,
  };

  // 0. Phase 4 (§9.2): the request's own requirement, judged FIRST and never
  //    party-exempt for an agent — an agent that IS the addressee passes the
  //    Phase 2 close-right check below, so that check cannot be the one that
  //    keeps a person's decision a person's.
  const refusedByRequirement = gateRequirement({ target, input, path, caller, callerIds, policy, isCreator, next });
  if (refusedByRequirement !== null) return refusedByRequirement;

  // An accept/reject riding a patch is a decision, whatever else the body
  // carries. The stores refuse it (a decide goes through decideSuggestion),
  // but the rating below ignores `action`, so it is gated on its own terms.
  if (input.action !== undefined) {
    const denied = deniedVerdict(policy, caller, "decide", path, marker);
    if (denied !== null) return refusalFor(denied, "decide", caller, { readHides: false });
  }

  // 1. Re-rate by the TARGET's type: the route can only rate by body shape.
  const required = requiredCapabilityForMarkerPatch(target.type, input);
  const action = capabilityAction(required);
  const deniedRequired = deniedVerdict(policy, caller, action, path, marker);
  if (deniedRequired !== null) {
    return refusalFor(deniedRequired, action, caller, { readHides: false });
  }

  const party = { principalId: "", aliases: callerIds };

  // 2. A payload rewrite keeps the original byline, so without `edit` only
  //    the creator (by host-vouched id) may make it.
  if (input.payload !== undefined) {
    const deniedEdit = deniedVerdict(policy, caller, "edit", path, marker);
    if (deniedEdit !== null && !refNamesCaller(target, party)) {
      if (deniedEdit.decision === "human_required") {
        return refusalFor(deniedEdit, "edit", caller, { readHides: false });
      }
      return {
        code: "forbidden",
        reason: "not_author",
        capability: ROLE_CAPABILITY[deniedEdit.role],
        required: "edit",
      };
    }
  }

  // 2b. Closing a suggestion settles it, so a rule that leaves `decide` to a person holds. An agent
  //     may still withdraw its own.
  if (input.status === "resolved" && target.type === "suggestion") {
    const deniedDecide = deniedVerdict(policy, caller, "decide", path, marker);
    const own = caller.kind === "agent" && refNamesCaller(target, party);
    if (deniedDecide?.decision === "human_required" && !own) {
      return refusalFor(deniedDecide, "decide", caller, { readHides: false });
    }
  }

  // 3. Closing or re-addressing an ADDRESSED thread is its parties' act
  //    unless the caller may `answer` for anyone. Reopening and replying pass.
  if (input.status === "resolved" || input.assignedTo !== undefined) {
    const deniedAnswer = deniedVerdict(policy, caller, "answer", path, marker);
    if (
      deniedAnswer !== null &&
      isAddressedThread(target) &&
      // A thread's party may close it whatever the rules say, but a member's token is not the party.
      (!closeRightAdmitsCaller(target, party) ||
        (deniedAnswer.decision === "human_required" && caller.kind === "member"))
    ) {
      if (deniedAnswer.decision === "human_required") {
        return refusalFor(deniedAnswer, "answer", caller, { readHides: false });
      }
      return {
        code: "forbidden",
        reason: "not_addressee",
        capability: ROLE_CAPABILITY[deniedAnswer.role],
        required: "edit",
      };
    }
  }

  return null;
}

/**
 * The requirement block of `gateMarkerPatch` (p4 §9.2). `null` = the patch
 * keeps every requirement it must; the Phase 2 steps then decide the rest.
 *
 *   stored = the target's requirement whatever its status; next = after the
 *   patch while the target is open.
 *
 *   1. lowering (rank down from `stored`, open or not): an agent never; a
 *      member with `edit` at the path, or the request's creator. Raising needs
 *      only the comment floor.
 *   2. closing, (re)assigning or deciding: an agent is refused while the
 *      marker carries any requirement after the patch, open or not; a member
 *      is judged against `next`, and under `addressee` must be the addressee
 *      or the creator.
 *
 * Replies, reopening and payload edits fall through.
 */
function gateRequirement(args: {
  target: Annotation;
  input: PatchMarkerBody;
  path: string;
  caller: PolicyPrincipal;
  callerIds: readonly string[];
  policy: PolicyEvaluator;
  isCreator: boolean;
  next: MarkerRequirement | undefined;
}): DocError | null {
  const { target, input, path, caller, callerIds, policy, isCreator, next } = args;
  // A member's token is held to a requirement exactly as an agent is.
  const agent = isAutomated(caller);
  // Lowering is judged against the STORED requirement whatever the marker's
  // status: a resolved request keeps it for the day a person reopens it (§9.2
  // "lower or lift: agent → human_required" has no open-only condition).
  const stored = storedRequirementOf(target);
  const after: MarkerRequirement | undefined =
    input.requires === undefined
      ? stored
      : input.requires === null
        ? undefined
        : normalizeRequirement(input.requires);

  if (stored !== undefined && requirementRank(after) < requirementRank(stored)) {
    if (agent) {
      return humanRequiredRequestError("lift_requirement", requirementMarker(target, stored), caller);
    }
    const deniedEdit = deniedVerdict(policy, caller, "edit", path);
    if (deniedEdit !== null && !isCreator) {
      return {
        code: "forbidden",
        reason: "capability_too_low",
        capability: ROLE_CAPABILITY[deniedEdit.role],
        required: "edit",
      };
    }
  }

  const closing = input.status === "resolved" || input.assignedTo !== undefined || input.action !== undefined;
  // An agent is judged against the requirement whatever the status, so it
  // cannot re-address a resolved request either; a member against `next`.
  const judged = agent ? after : next;
  if (closing && judged !== undefined) {
    if (agent) {
      return humanRequiredRequestError("answer", requirementMarker(target, judged), caller);
    }
    const addresseeId = target.assignedTo?.principalId;
    const isAddressee = addresseeId !== undefined && addresseeId !== "" && callerIds.includes(addresseeId);
    if (next === "addressee" && !(isAddressee || isCreator)) {
      return notAddressee(target.assignedTo?.name);
    }
  }
  return null;
}
