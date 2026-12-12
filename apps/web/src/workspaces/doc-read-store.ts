// Document read state machine for WEB-003 (read-only view).
//
// open(ws, path): GET /v1/workspaces/{ws}/docs/{path} → loading → loaded | failed.
// retry(): re-runs the failed ws/path pair.
//
// Stale-drop: a generation counter increments on every open(); responses from a
// previous generation are dropped silently (no state change, no telemetry), so
// switching documents mid-fetch can never bleed a late response.
//
// Failure classification mirrors docs-store.ts:
//   - envelope    (the daemon answered with the shared error envelope)
//   - unreachable (transport throw/timeout, unparseable error body, malformed 200)
//
// Telemetry: opaque ws id + event/count/code tags only. File paths, content,
// and marker bodies NEVER appear in tags.

import {
  isErrorEnvelope,
  classifyError,
  markerTypeTakesRequirement,
  normalizeRequirement,
  syncMessage,
  tryParseCapability,
  type Annotation,
  type Capability,
  type PrincipalRef,
} from "@draftmesh/contracts";
import type { DaemonRequest } from "../connection/connection-store";
import { parseAccessSource, type AccessSource } from "./access-summary";
import {
  noopTelemetry,
  type TagsFor,
  type Telemetry,
  type WebTelemetryEvent,
} from "../connection/telemetry";
import { readDeleteAllowedHeader, type DeletedBlock } from "./doc-delete";
import type { ListFailure } from "./list-failure";

export type DocReadState =
  | { status: "idle" }
  | { status: "loading"; ws: string; path: string }
  | {
      /**
       * A BINARY-format document (issue #139): the daemon's read is a bounded
       * metadata envelope — no content, no markers — and the editor never
       * mounts over it. This is the minimal pre-viewer floor; the opaque-doc
       * viewer shell (#141) replaces its rendering.
       */
      status: "binary";
      ws: string;
      path: string;
      byteSize: number;
      versionId: string;
      contentHash: string;
    }
  | {
      status: "loaded";
      ws: string;
      path: string;
      content: string;
      markers: Annotation[];
      degradedCount: number;
      orphanedCount: number;
      versionId: string;
      contentHash: string;
      /**
       * STORY-002 (grantee side): the ceiling the server authorized THIS read
       * at, read off the `x-dm-capability` response header. `null` means the
       * header was absent — the caller is the owner (or any unrestricted
       * principal) and nothing is capped.
       *
       * This is an HONEST-SURFACE hint, never a security boundary: the server
       * re-checks the grant on every write regardless of what the client
       * chooses to render. Its only job is to stop offering affordances that
       * would be rejected.
       *
       * Optional so the many hand-built `loaded` fixtures across the suites
       * keep compiling — an absent field and a `null` field mean the same
       * thing (unrestricted), which is exactly the header's own semantics.
       */
      capability?: Capability | null;
      /** Advisory eligibility for existing workspace-wide image writes, never write authority. */
      imageUploadAllowed?: boolean;
      /**
       * Issue #1648 (spec §4.4): the host's advisory "this caller may delete
       * this document", off `x-dm-delete-allowed`. Sent only by a host with
       * document delete switched on; absent everywhere else. A hint for showing
       * the control: the delete route authorizes on its own.
       */
      deleteAllowed?: boolean;
      /**
       * Issue #1648 (spec §7): this document was DELETED by someone else while
       * this tab held unsaved text. Set by the live-authorization recheck in
       * place of the access-lost teardown, for a caller allowed to read the
       * deleted file (History named the delete), so the editor stays mounted
       * with the text in it. While it is set no save may be sent. Cleared by
       * `clearDeletedElsewhere` once the document is restored.
       */
      deletedElsewhere?: DeletedBlock;
      /**
       * Issue #428 (specs/reviewer-seat-design.md D3/D4): the rung the server
       * runs the APPROVAL ops at for this read, off `x-dm-approval-capability`.
       * The host sends it only when it differs from `x-dm-capability` — today a
       * Reviewer seat, capped to `suggest` everywhere except approving and
       * answering a sign-off request. Absent header → the same as `capability`
       * (and an absent field here means the same thing, for the hand-built
       * fixtures). Gates the decision controls only; every edit-mode gate
       * stays on `capability`. Honest surface, never the boundary.
       */
      approvalCapability?: Capability | null;
      /**
       * Issue #285 review (AUD-3): true when the server admitted THIS read by
       * the caller's ROLE — today the `auditor` role — rather than by a grant,
       * read off `x-dm-role-admitted`.
       *
       * Capability alone cannot answer "may this person decide?", because one
       * right is not capped by capability: the addressee of an open sign-off
       * request may answer it whatever they hold (ADR-008 Amendment §A.2). A
       * `view` grantee named on a request may press Approve and have it land;
       * an auditor named on the same request may not, and the phone's queue
       * would otherwise clear the item with a receipt for a decision the
       * server refuses every time.
       *
       * Per-READ, deliberately, and NOT a tenant-level role: an auditor of org A holding a real `edit`
       * grant in org B is an ordinary grantee there (spec D2), and her org-B
       * reads carry nothing here. Absent means "not role-admitted" — an
       * honest-surface hint, never the boundary.
       */
      roleAdmitted?: boolean;
      /**
       * Issue #1185 (D2): WHERE this read's access came from — a document or
       * workspace-wide grant (direct or a group's), derived membership, or the
       * auditor role — off `x-dm-access-source` / `x-dm-access-group`. `null`
       * means the headers were absent: an owner or unrestricted principal, the
       * local daemon, or an older host. Optional for the hand-built fixtures;
       * an absent field means the same as `null`.
       *
       * Display only — the header's access pill says it — never a boundary.
       * Every writer of `loaded` (doOpen, fetchLoadedSnapshot and the
       * live-authorization recheck) must set it, like `capability`.
       */
      accessSource?: AccessSource | null;
      /**
       * ADR-008 Amendment (2026-09-06) §B: the approval stamps on this
       * document that are NOT an internal member's (a guest, a foreign-tenant
       * grantee), as the cloud host reports them. Absent on the local daemon
       * and on an older host — then every approval renders as before.
       */
      externalDeciders?: string[];
    }
  | { status: "failed"; ws: string; path: string; failure: ListFailure };

export interface DocReadStore {
  getState(): DocReadState;
  subscribe(listener: () => void): () => void;
  /** Load the document at the given workspace + path. Aborts/drops any previous fetch. Never rejects. */
  open(ws: string, path: string): Promise<void>;
  /**
   * Silently refresh the currently-loaded document without transitioning through
   * the "loading" state. Goes loaded→loaded (or loaded→failed) so the rendered
   * subtree is never unmounted. Used by marker-op stale handling so that the
   * CommentComposer and AnnotationChip compose surfaces survive the re-read.
   * If the store is not in the "loaded" state this falls back to open().
   * Never rejects.
   */
  silentRefresh(ws: string, path: string): Promise<void>;
  /**
   * Review iteration 2: same fetch as `silentRefresh`, but a genuine failure
   * NEVER transitions the shared state to "failed" (it is left completely
   * untouched) — instead the outcome is reported via the resolved boolean.
   * For callers with their own localized failure UI (e.g.
   * `use-marker-op-adopt.ts`) that must not risk the shared "loaded" state
   * (and whatever UI is mounted on it) being torn down for a failure they
   * can recover from on their own. See the implementation's doc comment for
   * the exact success/failure/dropped semantics. Never rejects.
   */
  trySilentRefresh(ws: string, path: string): Promise<boolean>;
  /**
   * Recheck read authority without adopting content over an unsaved editor.
   * `observe`, when given, receives the authorized read's version and raw
   * bytes (never adopted here) so the caller can tell its own save's echo
   * from a real change; it is not called when the body does not parse.
   */
  recheckAuthorization?(
    ws: string,
    path: string,
    observe?: (doc: ObservedDocVersion) => void
  ): Promise<"allowed" | "access_lost" | "unavailable">;
  /** Issue #1648: the document was restored; drop `deletedElsewhere`. */
  clearDeletedElsewhere?(ws: string, path: string): void;
  /** Preserve the local edit synchronously before a live authorization refusal. */
  registerAccessLossHandler?(handler: (ws: string, path: string) => void): () => void;
  /** Re-run the failed ws/path. No-op when not in failed state. */
  retry(): Promise<void>;
}

/** What an authorization recheck saw on the host, for echo detection. */
export interface ObservedDocVersion {
  versionId: string;
  /** The stored bytes, markers included. */
  content: string;
}

export interface DocReadStoreDeps {
  request: DaemonRequest;
  telemetry?: Telemetry;
  /** Abort the fetch after this many ms (default 5000). */
  timeoutMs?: number;
  /**
   * Issue #1648: asked when the recheck of a document holding unsaved text
   * answers 404 — is this a DELETED document this caller may read? The shell
   * supplies it and answers null without a request wherever the workspace
   * listing offers the caller no deleted files. Absent: never asked.
   */
  deletedProbe?: (ws: string, path: string) => Promise<DeletedBlock | null>;
}

/**
 * Build the request path for a document read. Each path segment is individually
 * percent-encoded so `/` separators between segments survive in the URL.
 */
export function docReadPath(ws: string, path: string): string {
  const encodedWs = encodeURIComponent(ws);
  const encodedPath = path.split("/").map(encodeURIComponent).join("/");
  return `/v1/workspaces/${encodedWs}/docs/${encodedPath}`;
}

/**
 * The `x-dm-capability` ceiling for a doc read, or null when absent/unusable.
 *
 * Defensive on two axes: `res.headers` is optional-chained because hand-rolled
 * Response stubs across the existing suites don't always provide it, and an
 * unrecognized value falls back to `null` (unrestricted) rather than a guess —
 * capping the UI on a value we can't interpret would hide real affordances.
 */
export function readCapabilityHeader(res: Response): Capability | null {
  try {
    return tryParseCapability(res.headers?.get?.("x-dm-capability") ?? null);
  } catch {
    return null;
  }
}

/**
 * The rung the approval ops run at for a doc read (`x-dm-approval-capability`,
 * issue #428), falling back to the `x-dm-capability` ceiling when the header is
 * absent or unusable — the host sends it only when the two differ.
 */
export function readApprovalCapabilityHeader(res: Response): Capability | null {
  let approval: Capability | null = null;
  try {
    approval = tryParseCapability(res.headers?.get?.("x-dm-approval-capability") ?? null);
  } catch {
    approval = null;
  }
  return approval ?? readCapabilityHeader(res);
}

/**
 * Whether the server admitted this read by ROLE rather than by a grant
 * (`x-dm-role-admitted: 1`, issue #285). Same defensive posture as
 * `readCapabilityHeader`: anything but the literal "1" — including a stubbed
 * Response with no headers — reads as false, so no affordance is hidden on a
 * value we could not interpret.
 */
export function readRoleAdmittedHeader(res: Response): boolean {
  try {
    return (res.headers?.get?.("x-dm-role-admitted") ?? null) === "1";
  } catch {
    return false;
  }
}

/**
 * The access source of a doc read (`x-dm-access-source` + `x-dm-access-group`,
 * issue #1185), or null when absent/unusable. Same defensive posture as
 * `readCapabilityHeader`: a stubbed Response without headers reads as null.
 */
export function readAccessSourceHeader(res: Response): AccessSource | null {
  try {
    const headers = res.headers;
    if (headers === undefined || typeof headers.get !== "function") return null;
    return parseAccessSource((h) => headers.get(h));
  } catch {
    return null;
  }
}

/** Missing, malformed and old-host image eligibility stays false. */
export function readImageUploadAllowedHeader(res: Response): boolean {
  try {
    return res.headers?.get?.("x-dm-image-upload-allowed") === "1";
  } catch {
    return false;
  }
}

/**
 * Lenient PrincipalRef hint parser — invalid refs are dropped (display hints only).
 */
function parsePrincipalRefHint(raw: unknown): PrincipalRef | null {
  if (raw === null || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r["name"] !== "string" || r["name"] === "") return null;
  const ref: PrincipalRef = { name: r["name"] };
  if (typeof r["principalId"] === "string") ref.principalId = r["principalId"];
  if (r["principalKind"] === "user" || r["principalKind"] === "service_account" || r["principalKind"] === "agent") {
    ref.principalKind = r["principalKind"];
  }
  return ref;
}

/**
 * Validate and parse a single raw marker object into an `Annotation`.
 *
 * Returns `null` when a required field is missing or has the wrong type.
 * Optional fields (`principalId`, `principalKind`, `timestamp`, `anchor`,
 * `orphaned`, `mentions`, `assignedTo`) are copied only when present with
 * the correct type.
 *
 * Exported so `parseMarkerOpBody` (marker-op-store.ts) can reuse the identical
 * validation logic — single source of truth for Annotation field rules.
 */
export function parseAnnotation(raw: unknown): Annotation | null {
  if (raw === null || typeof raw !== "object") return null;
  const m = raw as Record<string, unknown>;

  if (typeof m["id"] !== "string") return null;
  if (typeof m["type"] !== "string") return null;
  if (!Array.isArray(m["replies"])) return null;
  if (m["payload"] === null || typeof m["payload"] !== "object") return null;
  if (typeof m["spliceByteOffset"] !== "number") return null;

  // Status defaults to "open" when absent or unrecognised.
  const rawStatus = m["status"];
  const status =
    rawStatus === "open" || rawStatus === "resolved" ? rawStatus : "open";

  // author is required on Annotation; default null when absent.
  const author =
    m["author"] === null
      ? null
      : typeof m["author"] === "string"
        ? m["author"]
        : null;

  const annotation: Annotation = {
    type: m["type"] as Annotation["type"],
    id: m["id"] as string,
    author,
    status,
    replies: m["replies"] as Annotation["replies"],
    payload: m["payload"] as Annotation["payload"],
    spliceByteOffset: m["spliceByteOffset"] as number,
  };

  // Optional fields — only copy when present with correct type.
  if (typeof m["principalId"] === "string") annotation.principalId = m["principalId"];
  if (typeof m["principalKind"] === "string")
    annotation.principalKind = m["principalKind"] as Annotation["principalKind"];
  if (typeof m["timestamp"] === "string") annotation.timestamp = m["timestamp"];
  if (typeof m["anchor"] === "string") annotation.anchor = m["anchor"];
  if (m["orphaned"] === true) annotation.orphaned = true;
  // Response-only, exactly like `orphaned`, and stamped by the same daemon pass
  // (engine/src/docs/read-result.ts). Dropping it here left every Accept gate
  // that reads `marker.payloadInvalid` — the comments-panel chip, the in-place
  // action menu, and the mobile review screen — unable to ever see it: the arm
  // was reachable only from hand-built fixtures.
  if (m["payloadInvalid"] === true) annotation.payloadInvalid = true;
  // #741 D13: the paragraph a comment or question is anchored in changed after
  // it was written (or last replied to). Response-only, stamped by the same pass.
  if (m["contextChanged"] === true) annotation.contextChanged = true;

  if (Array.isArray(m["mentions"])) {
    const refs = (m["mentions"] as unknown[])
      .map(parsePrincipalRefHint)
      .filter((r): r is PrincipalRef => r !== null);
    if (refs.length > 0) annotation.mentions = refs;
  }
  const assignedTo = parsePrincipalRefHint(m["assignedTo"]);
  if (assignedTo !== null) annotation.assignedTo = assignedTo;
  // Phase 4: who must decide (questions and sign-off requests only), read
  // fail-closed — a present value the contract does not know reads "human".
  if (m["requires"] !== undefined && markerTypeTakesRequirement(annotation.type)) {
    const requires = normalizeRequirement(m["requires"]);
    if (requires !== undefined) annotation.requires = requires;
  }
  // Phase 4: the person an agent author worked for. Display only.
  const onBehalfOf = parsePrincipalRefHint(m["onBehalfOf"]);
  if (onBehalfOf !== null) annotation.onBehalfOf = onBehalfOf;

  return annotation;
}


/**
 * Validate-then-use parse of a GET /v1/workspaces/{ws}/docs/{path} body.
 *
 * Returns null when the body is unusable (triggers unreachable failure).
 *
 * Per-marker validation: id/type must be strings, replies must be an array,
 * payload must be an object, spliceByteOffset must be a number. Optional fields
 * are tolerated absent. Status defaults to "open" when absent or unrecognised.
 */
export function parseDocReadBody(raw: unknown): {
  content: string;
  markers: Annotation[];
  degradedCount: number;
  duplicateIdCount: number;
  versionId: string;
  contentHash: string;
  externalDeciders?: string[];
} | null {
  if (raw === null || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;

  const content = rec["content"];
  if (typeof content !== "string") return null;

  // ADR-008 Amendment (2026-09-06) §B: lenient — absent on the local daemon
  // and on an older host; a wrong shape is ignored, never a parse failure.
  const rawExternal = rec["externalDeciders"];
  const externalDeciders = Array.isArray(rawExternal)
    ? rawExternal.filter((v): v is string => typeof v === "string" && v !== "")
    : undefined;

  const rawMarkers = rec["markers"];
  if (!Array.isArray(rawMarkers)) return null;

  const versionId = rec["versionId"];
  if (typeof versionId !== "string") return null;

  const rawDegradedCount = rec["degradedCount"];
  const degradedCount =
    typeof rawDegradedCount === "number" ? rawDegradedCount : 0;

  const rawDuplicateIdCount = rec["duplicateIdCount"];
  const duplicateIdCount =
    typeof rawDuplicateIdCount === "number" ? rawDuplicateIdCount : 0;

  // feat-2026-07-16-signoff: markers-stripped prose hash for approval
  // staleness. Lenient default (like degradedCount) — an older daemon
  // without the field yields "", which the header treats as "no comparison
  // possible" rather than a parse failure.
  const rawContentHash = rec["contentHash"];
  const contentHash = typeof rawContentHash === "string" ? rawContentHash : "";

  const markers: Annotation[] = [];
  for (const item of rawMarkers) {
    const annotation = parseAnnotation(item);
    if (annotation === null) return null;
    markers.push(annotation);
  }

  return {
    content,
    markers,
    degradedCount,
    duplicateIdCount,
    versionId,
    contentHash,
    ...(externalDeciders !== undefined ? { externalDeciders } : {}),
  };
}

/**
 * Parse the bounded metadata envelope a binary-format document's read returns
 * (issue #139): `{ path, encoding: "binary", byteSize, versionId, contentHash }`.
 * Returns null for anything else — callers try the text shape first.
 */
export function parseBinaryDocReadBody(raw: unknown): {
  byteSize: number;
  versionId: string;
  contentHash: string;
} | null {
  if (raw === null || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  if (rec["encoding"] !== "binary") return null;
  const byteSize = rec["byteSize"];
  if (typeof byteSize !== "number") return null;
  const versionId = rec["versionId"];
  if (typeof versionId !== "string") return null;
  const contentHash = typeof rec["contentHash"] === "string" ? rec["contentHash"] : "";
  return { byteSize, versionId, contentHash };
}

export function createDocReadStore(deps: DocReadStoreDeps): DocReadStore {
  const telemetry = deps.telemetry ?? noopTelemetry;
  const timeoutMs = deps.timeoutMs ?? 5000;

  let state: DocReadState = { status: "idle" };
  const listeners = new Set<() => void>();
  const accessLossHandlers = new Set<(ws: string, path: string) => void>();

  // Stale-drop machinery: every open() bumps the generation; in-flight
  // responses from older generations return without touching anything.
  let generation = 0;
  let activeController: AbortController | null = null;

  function setState(next: DocReadState): void {
    state = next;
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // Subscriber errors are swallowed to preserve state-machine integrity.
      }
    }
  }

  /** Swallow telemetry errors so observers never corrupt state transitions. */
  function safeEmit<E extends WebTelemetryEvent>(event: E, tags?: TagsFor<E>): void {
    try {
      telemetry.emit(event, tags as TagsFor<E>);
    } catch {
      // intentionally swallowed
    }
  }

  async function doOpen(ws: string, path: string): Promise<void> {
    generation += 1;
    const gen = generation;

    // Abort the superseded fetch; its handlers drop on the generation check.
    activeController?.abort();
    const controller = new AbortController();
    activeController = controller;

    setState({ status: "loading", ws, path });
    safeEmit("web.doc.view", { ws, event: "open" });

    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    try {
      // cache:"no-store" (review iteration 1): silentRefresh() in particular
      // can re-GET this exact URL only moments after a prior read of it (the
      // marker-op adopt-canonical-content flow depends on this refresh
      // reflecting a write that just happened) — never let the browser HTTP
      // cache serve a stale copy instead of hitting the daemon.
      // Reviewer status (issue #209 D1): THIS fetch is a human opening the
      // document, so the server may record it; `silentRefresh` below issues the
      // identical GET without the header and is never counted as an open.
      res = await deps.request(docReadPath(ws, path), {
        signal: controller.signal,
        cache: "no-store",
        headers: { "x-dm-doc-open": "1" },
      });
    } catch {
      clearTimeout(timer);
      if (gen !== generation) return;
      const failure: ListFailure = { kind: "unreachable" };
      setState({ status: "failed", ws, path, failure });
      safeEmit("web.doc.view", { ws, event: "error-state-shown", errorCode: "unreachable" });
      return;
    }

    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    } finally {
      clearTimeout(timer);
    }

    if (gen !== generation) return; // stale — a newer open() owns the state

    if (!res.ok) {
      let failure: ListFailure;
      if (isErrorEnvelope(body)) {
        failure = { kind: "envelope", envelope: body };
        setState({ status: "failed", ws, path, failure });
        safeEmit("web.doc.view", {
          ws,
          event: "error-state-shown",
          errorCode: body.code,
        });
      } else {
        failure = { kind: "unreachable" };
        setState({ status: "failed", ws, path, failure });
        safeEmit("web.doc.view", { ws, event: "error-state-shown", errorCode: "unreachable" });
      }
      return;
    }

    const parsed = parseDocReadBody(body);
    if (parsed === null) {
      const binary = parseBinaryDocReadBody(body);
      if (binary !== null) {
        setState({ status: "binary", ws, path, ...binary });
        safeEmit("web.doc.view", { ws, event: "render-success", degradedCount: 0, orphanedCount: 0 });
        return;
      }
      const failure: ListFailure = { kind: "unreachable" };
      setState({ status: "failed", ws, path, failure });
      safeEmit("web.doc.view", { ws, event: "error-state-shown", errorCode: "unreachable" });
      return;
    }

    const { content, markers, degradedCount, versionId, contentHash, externalDeciders } = parsed;
    const orphanedCount = markers.filter((m) => m.orphaned === true).length;

    setState({
      status: "loaded",
      ws,
      path,
      content,
      markers,
      degradedCount,
      orphanedCount,
      versionId,
      contentHash,
      ...(externalDeciders !== undefined ? { externalDeciders } : {}),
      // BOTH writers of the "loaded" state must set this — see the twin call
      // site in fetchLoadedSnapshot. `capability` is optional (so the existing
      // hand-built fixtures still compile), which means a future third writer
      // that forgets it gets NO compile error: it would silently un-cap the
      // mode UI instead.
      capability: readCapabilityHeader(res),
      imageUploadAllowed: readImageUploadAllowedHeader(res),
      deleteAllowed: readDeleteAllowedHeader(res),
      approvalCapability: readApprovalCapabilityHeader(res),
      roleAdmitted: readRoleAdmittedHeader(res),
      accessSource: readAccessSourceHeader(res),
    });

    safeEmit("web.doc.view", { ws, event: "render-success", degradedCount, orphanedCount });
    if (degradedCount > 0) {
      safeEmit("web.doc.view", { ws, event: "degraded-marker-shown", degradedCount });
    }
    if (orphanedCount > 0) {
      safeEmit("web.doc.view", { ws, event: "orphaned-marker-shown", orphanedCount });
    }
  }

  // The .catch net keeps the "never rejects" contract; doOpen is written to
  // never throw, so this is last-resort only.
  function open(ws: string, path: string): Promise<void> {
    return doOpen(ws, path).catch(() => {
      setState({ status: "failed", ws, path, failure: { kind: "unreachable" } });
    });
  }

  /**
   * Review iteration 2: the shared fetch/parse mechanics behind both
   * `silentRefresh` (which reflects a failure onto the shared `state`) and
   * `trySilentRefresh` (which does NOT — see that method's doc comment).
   * Returns:
   *   - `{ kind: "ok" }` — the store was updated to "loaded" with the fresh
   *     content (fetch succeeded for THIS ws/path).
   *   - `{ kind: "dropped" }` — a newer `open()`/refresh superseded this one
   *     (the stale-drop generation guard fired) before it could complete;
   *     the store's state was left untouched deliberately — whatever
   *     superseded this call owns reporting its own outcome.
   *   - `{ kind: "failed"; failure }` — the fetch/parse genuinely failed for
   *     THIS ws/path; the store's state was left untouched by this function
   *     (callers decide whether/how to reflect that).
   * Never throws (matches every other method on this store).
   */
  async function fetchLoadedSnapshot(
    ws: string,
    path: string
  ): Promise<{ kind: "ok" } | { kind: "dropped" } | { kind: "failed"; failure: ListFailure }> {
    // Bump generation to drop any in-flight open() responses.
    generation += 1;
    const gen = generation;

    // Abort any previous fetch (from a prior open()).
    activeController?.abort();
    const controller = new AbortController();
    activeController = controller;

    // Note: we intentionally do NOT call setState({ status: "loading" }) here.
    // The caller stays in the "loaded" state so the rendered subtree is never
    // unmounted.

    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res: Response;
    try {
      // cache:"no-store" (review iteration 1): silentRefresh() in particular
      // can re-GET this exact URL only moments after a prior read of it (the
      // marker-op adopt-canonical-content flow depends on this refresh
      // reflecting a write that just happened) — never let the browser HTTP
      // cache serve a stale copy instead of hitting the daemon.
      res = await deps.request(docReadPath(ws, path), { signal: controller.signal, cache: "no-store" });
    } catch {
      clearTimeout(timer);
      if (gen !== generation) return { kind: "dropped" };
      return { kind: "failed", failure: { kind: "unreachable" } };
    }

    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    } finally {
      clearTimeout(timer);
    }

    if (gen !== generation) return { kind: "dropped" };

    if (!res.ok) {
      const failure: ListFailure = isErrorEnvelope(body)
        ? { kind: "envelope", envelope: body }
        : { kind: "unreachable" };
      return { kind: "failed", failure };
    }

    const parsed = parseDocReadBody(body);
    if (parsed === null) {
      const binary = parseBinaryDocReadBody(body);
      if (binary !== null) {
        // A refresh finding the doc is (now) binary: same terminal state the
        // open path produces — never a decode error, never CM6 over bytes.
        setState({ status: "binary", ws, path, ...binary });
        return { kind: "ok" };
      }
      return { kind: "failed", failure: { kind: "unreachable" } };
    }

    const { content, markers, degradedCount, versionId, contentHash, externalDeciders } = parsed;
    const orphanedCount = markers.filter((m) => m.orphaned === true).length;

    setState({
      status: "loaded",
      ws,
      path,
      content,
      markers,
      degradedCount,
      orphanedCount,
      versionId,
      contentHash,
      ...(externalDeciders !== undefined ? { externalDeciders } : {}),
      // Re-read on EVERY refresh: a silentRefresh that rebuilt `loaded`
      // without this would silently un-cap the mode UI mid-session. Twin of
      // the call site in doOpen — both must stay in sync.
      capability: readCapabilityHeader(res),
      imageUploadAllowed: readImageUploadAllowedHeader(res),
      deleteAllowed: readDeleteAllowedHeader(res),
      approvalCapability: readApprovalCapabilityHeader(res),
      roleAdmitted: readRoleAdmittedHeader(res),
      accessSource: readAccessSourceHeader(res),
    });
    return { kind: "ok" };
  }

  /**
   * Fetch the doc and update state loaded→loaded without emitting a "loading"
   * intermediate. This keeps the rendered subtree (CommentComposer, AnnotationChip)
   * mounted across marker-op stale re-reads so React-local compose state survives.
   * Falls back to open() when the store is not in "loaded" state.
   */
  async function silentRefresh(ws: string, path: string): Promise<void> {
    if (state.status !== "loaded") {
      await open(ws, path);
      return;
    }
    const result = await fetchLoadedSnapshot(ws, path);
    if (result.kind === "failed") {
      setState({ status: "failed", ws, path, failure: result.failure });
    }
    // "ok": fetchLoadedSnapshot already called setState. "dropped": a newer
    // call owns the outcome — leave state untouched.
  }

  /**
   * Review iteration 2 (adopt-failure banner was unreachable — a real
   * `silentRefresh()` failure flipped the WHOLE shared store to "failed",
   * which document-view.tsx's top-level render switch intercepts before its
   * "loaded" branch (where the intended inline failure banner lives),
   * tearing down the mounted editor for a failure the caller has its own
   * localized recovery UI for). Same fetch as `silentRefresh`, but on a
   * genuine failure this NEVER touches the shared `state` — it is left
   * completely untouched (still whatever it was, e.g. still "loaded" with
   * the pre-refresh content), and the failure is only reported via the
   * resolved boolean. Used by `use-marker-op-adopt.ts`, which owns its own
   * terminal-failure signal (`adoptState.status === "failed"`) end-to-end
   * instead of relying on this store's primary status field.
   *
   * Resolves `true` when the store ends up "loaded" for this exact ws/path
   * (a genuine success), OR when a newer call superseded this one (the
   * stale-drop case — that newer call, or whatever triggered it, owns
   * reporting its own outcome, so this is not treated as OUR failure).
   * Resolves `false` when THIS fetch itself failed outright, OR — review
   * iteration 3 — when the store isn't in "loaded" state at call time.
   *
   * Review iteration 3 (silent-failure-hunter HIGH): this used to fall back
   * to `open()` when not already "loaded", exactly like `silentRefresh`.
   * That broke this method's own never-shared-state-mutation contract:
   * `open()` unconditionally transitions the shared state through "loading"
   * and, on failure, "failed" — both intercepted by `document-view.tsx`'s
   * top-level render switch BEFORE the "loaded" branch that hosts
   * `MarkerAdoptFailureBanner`, tearing down the mounted editor exactly like
   * the bug class review iteration 2 exists to eliminate. The narrow window
   * this branch guards (this hook's effect running after some OTHER
   * concurrent path — a `workspace.file.changed` background `silentRefresh`,
   * or the 412-stale reload's `silentRefresh` — has already flipped the
   * shared store away from "loaded") must be treated as a hard failure of
   * THIS call: return `false` and leave `state` completely untouched, and
   * let the caller's own localized "failed" UI (the adopt banner) handle it,
   * same as any other `trySilentRefresh` failure. Never rejects.
   */
  async function trySilentRefresh(ws: string, path: string): Promise<boolean> {
    if (state.status !== "loaded") {
      return false;
    }
    const result = await fetchLoadedSnapshot(ws, path);
    return result.kind !== "failed";
  }

  function retry(): Promise<void> {
    if (state.status !== "failed") return Promise.resolve();
    return open(state.ws, state.path);
  }

  async function recheckAuthorization(
    ws: string,
    path: string,
    observe?: (doc: ObservedDocVersion) => void
  ): Promise<"allowed" | "access_lost" | "unavailable"> {
    const gen = generation;
    if (state.status !== "loaded" || state.ws !== ws || state.path !== path) return "unavailable";
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await deps.request(docReadPath(ws, path), { signal: controller.signal, cache: "no-store" });
      if (gen !== generation || state.status !== "loaded" || state.ws !== ws || state.path !== path) {
        void response.body?.cancel().catch(() => {});
        return "unavailable";
      }
      // A 401 that survives the connection store's recovery is a credential
      // problem (the store has already moved to sign-in when the session is
      // gone), not this document being revoked: never access_lost.
      if (response.status === 401) {
        void response.body?.cancel().catch(() => {});
        return "unavailable";
      }
      if (response.status === 403 || response.status === 404) {
        let body: unknown = null;
        try { body = await response.json(); } catch { /* A refusal remains a refusal. */ }
        if (gen !== generation || state.status !== "loaded" || state.ws !== ws || state.path !== path) return "unavailable";
        if (response.status === 404 && deps.deletedProbe !== undefined) {
          let block: DeletedBlock | null = null;
          try { block = await deps.deletedProbe(ws, path); } catch { block = null; }
          if (gen !== generation || state.status !== "loaded" || state.ws !== ws || state.path !== path) return "unavailable";
          if (block !== null) {
            // Deleted, and this caller may still read it: keep the editor and
            // its unsaved text (spec §7). The view shows the deleted banner
            // and holds every save; nothing is torn down.
            setState({ ...state, deletedElsewhere: block });
            return "allowed";
          }
        }
        for (const handler of accessLossHandlers) {
          try { handler(ws, path); } catch { /* An observer cannot retain access. */ }
        }
        // A previously authorized background GET must not replay its bytes
        // after this newer refusal has cleared the document.
        generation += 1;
        activeController?.abort();
        const policy = classifyError("not_found");
        const envelope = isErrorEnvelope(body) ? body : { code: "not_found" as const,
          action: policy.action, message: syncMessage(policy.action), retryable: policy.retryable };
        setState({ status: "failed", ws, path, failure: { kind: "envelope", envelope } });
        return "access_lost";
      }
      // The authorized body belongs to the dirty-editor reconciliation later.
      // Only current capabilities change now; saved bytes/base remain intact.
      // A caller that asks to observe it gets the version and bytes, to tell
      // its own save's echo from a real change; nothing here adopts them.
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        return "unavailable";
      }
      if (observe === undefined) {
        void response.body?.cancel().catch(() => {});
      } else {
        let body: unknown = null;
        try { body = await response.json(); } catch { body = null; }
        if (gen !== generation || state.status !== "loaded" || state.ws !== ws || state.path !== path) return "unavailable";
        const parsed = parseDocReadBody(body);
        if (parsed !== null) {
          try { observe({ versionId: parsed.versionId, content: parsed.content }); } catch { /* An observer cannot change authority. */ }
        }
      }
      // A read that answers again means the document is live (restored
      // elsewhere): the deleted mark, if any, goes.
      const { deletedElsewhere: _restored, ...live } = state;
      setState({ ...live, capability: readCapabilityHeader(response),
        imageUploadAllowed: readImageUploadAllowedHeader(response),
        deleteAllowed: readDeleteAllowedHeader(response),
        approvalCapability: readApprovalCapabilityHeader(response), roleAdmitted: readRoleAdmittedHeader(response),
        accessSource: readAccessSourceHeader(response) });
      return "allowed";
    } catch { return "unavailable"; }
    finally { clearTimeout(timer); }
  }

  return {
    getState: () => state,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    open,
    silentRefresh: (ws, path) =>
      silentRefresh(ws, path).catch(() => {
        setState({ status: "failed", ws, path, failure: { kind: "unreachable" } });
      }),
    trySilentRefresh: (ws, path) => trySilentRefresh(ws, path).catch(() => false),
    recheckAuthorization,
    clearDeletedElsewhere(ws, path) {
      if (state.status !== "loaded" || state.ws !== ws || state.path !== path || state.deletedElsewhere === undefined) return;
      const { deletedElsewhere: _gone, ...rest } = state;
      setState(rest);
    },
    registerAccessLossHandler(handler) {
      accessLossHandlers.add(handler);
      return () => { accessLossHandlers.delete(handler); };
    },
    retry,
  };
}
