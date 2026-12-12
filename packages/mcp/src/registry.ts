// Tool metadata is shared by MCP registration, CLI help, and generated references.
// Tool-specific guidance stays here; repeated field guidance is in instructions.ts.
// Validation and host-dependent capability gates are independent of that prose.
import { z } from "zod";
import { WORKSPACE_KINDS, SUGGESTION_REJECT_REASON_MAX } from "@draftmesh/contracts";
// Leaf modules only (#1011): every CLI verb evaluates this registry, so the
// bounds it states come from modules that import nothing, never from the
// workspace map or marker-ops (yaml and the markdown parser).
import { WORKSPACE_MAP_CONTRIBUTED_CHARS, WORKSPACE_MAP_DEFAULT_DEPTH, WORKSPACE_MAP_MAX_DEPTH } from "@draftmesh/engine/docs/workspace-map-limits";
import { QUESTION_OPTIONS_MAX, QUESTION_OPTION_MAX_CHARS } from "@draftmesh/engine/docs/question-limits";
import type { DecideSuggestionAuthority, DocOp, McpSurface } from "./surface.js";
import { AGENT_SEARCH_DEFAULT_LIMIT, DOC_PAGE_LIMIT } from "./read-limits.js";

/** Mirrors the daemon's parseListQuery bounds so paging behaves identically. */
const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 1000;

/**
 * Mirrors searchDocs' own limit bounds so the schema and the engine agree. The
 * QUERY length is deliberately not mirrored (the engine validates the trimmed
 * string — see the tool's schema comment); an integer bound has no such
 * normalization step, so pinning it here is safe and gives a better error.
 */
// Issue #999: the agent door defaults to 10 hits (the /v1 route keeps 50); the
// maximum still mirrors the engine.
const SEARCH_DEFAULT_LIMIT = AGENT_SEARCH_DEFAULT_LIMIT;
const SEARCH_MAX_LIMIT = 200;

/** read_inbox's page bounds (specs/agent-inbox-on-mcp-design.md). */
export const INBOX_DEFAULT_LIMIT = 20;
export const INBOX_MAX_LIMIT = 50;


const DECIDE_TOOL_DESCRIPTION: Record<DecideSuggestionAuthority, string> = {
  "document-owner":
    "Accept or reject a suggestion only when asked, where the document's owner granted you decide.",
  // #309 D2: the local door. The authority is a switch on a WORKSPACE, which
  // the person owns and can flip while you are connected — so the description
  // names it, says what `forbidden` means here, and keeps the "only when
  // asked" sentence.
  "workspace-switch":
    "Accept or reject a suggestion only when asked, where the workspace switch allows it. Forbidden means the switch is off; do not retry.",
  // #310 D5: account opt-in plus the person's own edit access. Initialization
  // instructions distinguish the two refusals and name the exact setting.
  "user-opt-in":
    "Accept or reject only when asked, with account opt-in and edit access. Disabled: reply_to_marker; do not retry.",
  // Phase 4: the OSS server door. Agents are peers: they decide when they have
  // what they need, and a person-only decision is refused as human_required.
  "role-policy":
    "Accept or reject a suggestion when you have what you need. If a person must decide, the call is refused with human_required — reply in the thread and hand it off.",
};

/** Phase 4 (p4-interfaces §7.3): who must close a question or sign-off request. */
const requires = z
  .enum(["human", "addressee"])
  .optional()
  .describe("Who must decide: human = any person; addressee = only the named person (must be a person).");


const workspaceId = z
  .string()
  .min(1);

const docPath = z
  .string()
  .min(1);

const pageSize = z
  .number()
  .int()
  .min(1)
  .max(MAX_PAGE_SIZE)
  .optional()
  .describe(`Default ${DEFAULT_PAGE_SIZE}.`);

const cursor = z
  .string()
  .min(1)
  .optional();

/** Issue #999: orientation results are compact unless asked for full rows. */
const verbose = z.boolean().optional();

/**
 * Mirrors the daemon's `isValidPrincipalField` bounds (parse.ts: ≤512 chars, no
 * control characters), so a principal filter the `/v1` marker-query route would
 * reject with 400 is rejected identically at the tool schema — the
 * trust-boundary NFR, and the reason a valid query cannot behave differently on
 * the two surfaces.
 */
const principalFilter = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[^\x00-\x1f\x7f]*$/, "must not contain control characters");

/**
 * One mention entry (issue #163 D6): a principal ref exactly as marker authors
 * carry one, OR a group ref. The groupId-XOR-principalId/principalKind rule the
 * daemon's `tryParsePrincipalRef` answers with 400 is structural here — a union
 * of two closed objects, so a ref combining the shapes never leaves the schema.
 * Field bounds are `principalFilter`'s (the daemon's isValidPrincipalField).
 */
const mentionRef = z.union([
  z.strictObject({
    name: principalFilter,
    principalId: principalFilter
      .optional(),
    principalKind: z.enum(["user", "service_account", "agent"]).optional(),
  }),
  z.strictObject({
    name: principalFilter,
    groupId: principalFilter,
  }),
]);

/** This door's sanity cap, not a mirror — the /v1 routes bound no count. */
const MAX_MENTIONS = 20;

const mentionsArg = z
  .array(mentionRef)
  .max(MAX_MENTIONS)
  .optional();

export type MentionRefArg = z.infer<typeof mentionRef>;

const baseVersionId = z
  .string()
  .min(1);

/**
 * save_doc's variant: optional, because the wire's CREATE form is an empty
 * baseVersionId over a path that does not exist yet (writeDocument and the
 * cloud store agree on this contract). Omitted → "" on the wire; an omitted
 * base against an EXISTING document fails safely with base_required, so a
 * forgotten base can never silently overwrite anything.
 */
const saveBaseVersionId = z
  .string()
  .min(1)
  .optional()
  .describe(
    "Last-read versionId; omit only for a new file."
  );

const markerId = z
  .string()
  .min(1);

/**
 * The AddMarkerBody anchor, in the wire's own shape. The quote drives
 * placement (the engine re-anchors to where the quoted passage occurs);
 * the offset is a hint for disambiguating duplicate occurrences, so the tool
 * lets an agent omit it rather than forcing offset arithmetic.
 */
const anchor = z
  .strictObject({
    quote: z
      .string()
      .min(1),
    spliceByteOffset: z
      .number()
      .int()
      .min(0)
      .optional(),
  });

/**
 * `ask_question`'s caps (spec question-markers-design D1). Mirrored here in
 * PROSE (the schema stays loose) rather than as Zod bounds, for the reason
 * `create_workspace`'s name validation gives: `computeAddMarker` is the one
 * authority on what a question marker may carry, so the door must answer the
 * same `bad_request` it would — a Zod-level rejection is an "Input validation
 * error" protocol fault with a different shape, and the two doors would then
 * disagree about which asks are valid. Validated in `validateQuestionAsk`.
 */
const QUESTION_MAX_OPTIONS = QUESTION_OPTIONS_MAX;
const QUESTION_MAX_OPTION_CHARS = QUESTION_OPTION_MAX_CHARS;


export type ToolDoor = "local" | "cloud" | "both";
export interface ToolDescriptor {
  name: string;
  title: string;
  description: string;
  inputSchema: z.ZodObject;
  group: string;
  groupOrder: number;
  door: ToolDoor;
  gate: keyof McpSurface | null;
  /**
   * Issue #440: the tool ONLY ever resolves its store workspace-grained (no
   * docPath) — list_docs, query_markers, search_docs, read_workspace_map. A
   * door that refuses every such resolve by construction
   * (`McpSurface.servesWorkspaceMaps: false`) therefore never lists it: the
   * same statement that already keeps the map resource out of
   * `resources/list`, so the two cannot disagree.
   */
  workspaceGrained?: true;
  /**
   * Issue #440: the document operation the handler resolves its store for —
   * the SAME op it passes to `resolveDocStore` (server.ts reads it from here,
   * so the two cannot drift). A door that knows its credential's reach
   * (`McpSurface.reachesDocOp`) lists the tool only where that op is
   * reachable on some document. Declared on the write tools; every read
   * resolves at `view`, which any grant reaches.
   */
  docOp?: DocOp;
  /**
   * #943: arguments the schema still ACCEPTS (and the handler treats exactly
   * as before) that `tools/list` leaves out on this door, because no call can
   * succeed with them here. Computed from the surface like a description.
   */
  unadvertised?: readonly string[];
}

/** Metadata reads capabilities only; constructing a catalog never calls the host. */
export function createToolDefinitions(surface: Partial<McpSurface> = {}) {
  return {
    // Issue #440: an agent credential's own scope, so the grant can be learned
    // without being refused first. Structural like `task`: only a surface that
    // supplies `whoami` lists it — the hosted postures, and since #1181 the
    // local daemon.
    whoami: {
      name: "whoami",
      group: "identity",
      groupOrder: 0,
      door: "both",
      gate: "whoami",
      title: "Who am I",
      description:
        "Show identity, grants and acting person; pass workspaceId (and path) to see what you may do there.",
      // Phase 4: a path needs its workspace; the handler refuses one alone.
      inputSchema: z.strictObject({ workspaceId: workspaceId.optional(), path: docPath.optional() }),
    },
    list_people: {
      name: "list_people",
      group: "identity",
      groupOrder: 1,
      door: "both",
      gate: "listPeople",
      docOp: "mentionables",
      title: "Find people",
      description:
        "Find grant-visible people and decision eligibility.",
      inputSchema: z.strictObject({
        workspaceId: z.string().min(1),
        // #1181 D3: optional for a person's own session, but a hosted agent
        // credential is refused without it — say so where the agent looks.
        path: z.string().min(1).optional().describe("Document path; required for agent credentials."),
        query: z.string().max(512).optional(),
      }),
    },
    list_workspaces: {
      name: "list_workspaces",
      group: "read",
      groupOrder: 0,
      door: "both",
      gate: null,
      title: "List workspaces",
      description:
        "List workspaces. Missing docCount/entryDoc means unknown, not empty; unnamed rows carry unnamed:true.",
      // A strict empty object rather than `{}`: an empty raw shape generates a
      // schema WITHOUT `additionalProperties: false`, and the wire-contract NFR
      // requires every tool schema to be closed.
      inputSchema: z.strictObject({ verbose }),
    },
    list_docs: {
      name: "list_docs",
      group: "read",
      groupOrder: 2,
      door: "both",
      gate: null,
      workspaceGrained: true,
      title: "List documents",
      description:
        "List paths and titles. Prefer read_workspace_map.",
      inputSchema: z.strictObject({ workspaceId, pageSize, cursor, verbose }),
    },
    read_doc: {
      name: "read_doc",
      group: "read",
      groupOrder: 3,
      door: "both",
      gate: null,
      title: "Read document",
      description:
        "Read content, markers and versionId.",
      inputSchema: z.strictObject({
        workspaceId,
        path: docPath,
        offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
        limit: z.number().int().min(1).max(DOC_PAGE_LIMIT).optional(),
        section: z.string().min(1).optional(),
      }),
    },
    read_workspace_map: {
      name: "read_workspace_map",
      group: "read",
      groupOrder: 1,
      door: "both",
      gate: null,
      workspaceGrained: true,
      title: "Workspace map",
      description:
        "Read titles and summaries by folder, or a document's heading slugs. Retry partial results." +
        (surface.workspaceChanges !== undefined
          ? " Pass `changedSince` to list changed or added documents; folder counts stay whole."
          : ""),
      // #943: without a change source every changedSince call is refused
      // (bad_request), so this door does not advertise it; it still accepts
      // and refuses it exactly as before.
      unadvertised: surface.workspaceChanges !== undefined ? [] : ["changedSince"],
      inputSchema: z.strictObject({
        workspaceId,
        path: z
          .string()
          .optional()
          .describe(
            "Folder or document path; default root."
          ),
        depth: z
          .number()
          .int()
          .min(1)
          .max(WORKSPACE_MAP_MAX_DEPTH)
          .optional()
          .describe(
            `Folder levels below path; default ${WORKSPACE_MAP_DEFAULT_DEPTH}.`
          ),
        format: z
          .enum(["markdown", "json"])
          .optional()
          .describe(
            "Default markdown; json returns the tree."
          ),
        changedSince: z
          .string()
          .optional()
          .describe(
            "Earlier versionId; unknown ids return not_found."
          ),
      }),
    },
    read_doc_version: {
      name: "read_doc_version",
      group: "read",
      groupOrder: 4,
      door: "both",
      gate: null,
      title: "Read old version",
      description:
        "Earlier content without markers, by a versionId from read_history.",
      inputSchema: z.strictObject({
        workspaceId,
        path: docPath,
        versionId: z.string().min(1),
      }),
    },
    read_asset: {
      name: "read_asset",
      group: "read",
      groupOrder: 5,
      door: "both",
      gate: null,
      title: "Read image",
      description:
        "Read a workspace image: metadata plus base64 content.",
      inputSchema: z.strictObject({
        workspaceId,
        path: z
          .string()
          .min(1)
          .describe(
            "Workspace-relative resolved image path."
          ),
        docPath: docPath.optional(),
      }),
    },
    read_history: {
      name: "read_history",
      group: "read",
      groupOrder: 6,
      door: "both",
      gate: null,
      title: "Version history",
      description:
        "Versions newest first, with what each changed; a decided suggestion keeps its wording and reject reason.",
      inputSchema: z.strictObject({ workspaceId, path: docPath, pageSize, cursor }),
    },
    query_markers: {
      name: "query_markers",
      group: "read",
      groupOrder: 7,
      door: "both",
      gate: null,
      workspaceGrained: true,
      title: "Find markers",
      description:
        "Find a workspace's markers. Filters combine with AND; not paginated.",
      inputSchema: z.strictObject({
        workspaceId,
        assignedTo: principalFilter
          .optional()
          .describe("Principal id, or \"me\"."),
        mentions: principalFilter
          .optional()
          .describe("Principal id, or \"me\"."),
        status: z.enum(["open", "resolved"]).optional(),
        // Hand-mirrors the daemon's MARKERS_QUERY_TYPES (apps/daemon/src/parse.ts)
        // — the authority for what the `/v1` marker-query route accepts, and not
        // importable from here. It is WIDER than the create-set: "approval" is a
        // record a human made, queryable but never writable through this door.
        type: z
          .enum(["comment", "question", "answer", "suggestion", "approval_request", "approval"])
          .optional(),
      }),
    },
    // specs/agent-inbox-on-mcp-design.md: what is waiting on THIS credential,
    // across the scopes its posture states (`inboxScopes`). Read-only, stateless
    // and unmetered. Cloud-only (no CLI verb in this build); a task callback
    // never supplies the seam, so it never lists the tool.
    read_inbox: {
      name: "read_inbox",
      group: "read",
      groupOrder: 10,
      door: "cloud",
      gate: "inboxScopes",
      title: "Inbox",
      description:
        "Threads waiting on you: assigned or mentioning you, replies to your threads, answers to your questions. Follow nextCursor to finish a poll; a repeated markerId is an update.",
      inputSchema: z.strictObject({
        workspaceId: z.string().min(1).optional(),
        since: z.string().min(1).optional().describe("An earlier asOf: only threads changed since."),
        limit: z.number().int().min(1).max(INBOX_MAX_LIMIT).optional().describe(`Default ${INBOX_DEFAULT_LIMIT}.`),
        cursor,
      }),
    },
    find_questions: {
      name: "find_questions",
      group: "read",
      groupOrder: 9,
      door: "both",
      gate: null,
      title: "Open questions",
      description:
        "Open questions, plus prose candidates to track with ask_question at their anchor.",
      inputSchema: z.strictObject({ workspaceId, path: docPath }),
    },
    search_docs: {
      name: "search_docs",
      group: "read",
      groupOrder: 8,
      door: "both",
      gate: null,
      workspaceGrained: true,
      title: "Search documents",
      description:
        (surface.semantic !== undefined
          ? "Search documents by name, text or meaning; retry an empty indexing or indexPartial result."
          : "Search documents by name or text; semantic mode is not available on this server."),
      inputSchema: z.strictObject({
        workspaceId,
        // Deliberately NOT length-capped here: searchDocs validates the TRIMMED
        // query (1..512), so a `.max(512)` schema would reject strings the
        // engine — and therefore the /v1 route — accepts. One authority.
        query: z.string().min(1).describe("1-512 chars after trimming."),
        mode: z
          .enum(["name", "text", "semantic"])
          .describe(
            surface.semantic !== undefined ? "name: fuzzy path; text: prose; semantic: meaning." : "name: fuzzy path; text: prose; semantic: not available on this server."
          ),
        limit: z
          .number()
          .int()
          .min(1)
          .max(SEARCH_MAX_LIMIT)
          .optional()
          .describe(`Default ${SEARCH_DEFAULT_LIMIT}.`),
        verbose,
      }),
    },
    add_comment: {
      name: "add_comment",
      group: "write",
      groupOrder: 0,
      door: "both",
      gate: null,
      docOp: "marker_comment",
      title: "Comment",
      description:
        "Comment on a passage; use ask_question for a decision.",
      inputSchema: z.strictObject({
        workspaceId,
        path: docPath,
        baseVersionId,
        anchor,
        text: z.string().min(1),
        mentions: mentionsArg,
      }),
    },
    ask_question: {
      name: "ask_question",
      group: "write",
      groupOrder: 1,
      door: "both",
      gate: null,
      docOp: "marker_comment",
      title: "Ask question",
      description:
        "Ask a tracked question, with optional choices and assignee.",
      inputSchema: z.strictObject({
        workspaceId,
        path: docPath,
        baseVersionId,
        anchor,
        prompt: z
          .string()
          .describe(
            "Nonempty after trimming."
          ),
        options: z
          .array(z.string())
          .optional()
          .describe(
            `Up to ${QUESTION_MAX_OPTIONS} choices of ${QUESTION_MAX_OPTION_CHARS} chars.`
          ),
        assignedTo: z
          .strictObject({
            name: principalFilter,
            principalId: principalFilter
              .optional(),
          })
          .optional()
          .describe(
            "Assignee; omit for anyone."
          ),
        mentions: mentionsArg,
        requires,
      }),
    },
    reply_to_marker: {
      name: "reply_to_marker",
      group: "write",
      groupOrder: 2,
      door: "both",
      gate: null,
      docOp: "marker_comment",
      title: "Reply",
      description:
        "Reply on a marker without resolving it; a question stays open.",
      inputSchema: z.strictObject({
        workspaceId,
        path: docPath,
        baseVersionId,
        markerId,
        text: z.string().min(1),
        mentions: mentionsArg,
      }),
    },
    answer_question: {
      name: "answer_question",
      group: "write",
      groupOrder: 3,
      door: "both",
      gate: null,
      docOp: "marker_comment",
      title: "Answer question",
      description:
        "Answer and close a question marker; reopen with set_marker_status.",
      inputSchema: z.strictObject({
        workspaceId,
        path: docPath,
        baseVersionId,
        markerId,
        text: z.string().min(1),
        because: z.string().optional().describe("Optional line after a choice label."),
      }),
    },
    set_marker_status: {
      name: "set_marker_status",
      group: "write",
      groupOrder: 4,
      door: "both",
      gate: null,
      docOp: "marker_comment",
      title: "Resolve or reopen",
      description:
        "Resolve or reopen a marker; close a question with answer_question.",
      inputSchema: z.strictObject({
        workspaceId,
        path: docPath,
        baseVersionId,
        markerId,
        status: z.enum(["open", "resolved"]),
      }),
    },
    suggest_edit: {
      name: "suggest_edit",
      group: "write",
      groupOrder: 5,
      door: "both",
      gate: null,
      docOp: "marker_suggest",
      title: "Suggest edit",
      description:
        "Propose a text change for review: replace/delete the quote, or insert after it; applies nothing.",
      inputSchema: z.strictObject({
        workspaceId,
        path: docPath,
        baseVersionId,
        anchor,
        op: z.enum(["replace", "insert", "delete"]),
        replacement: z
          .string()
          .optional()
          .describe(
            "replace: may be empty; insert: nonempty; ignored for delete."
          ),
        note: z
          .string()
          .optional(),
        mentions: mentionsArg,
      }),
    },
    decide_suggestion: {
      name: "decide_suggestion",
      group: "decide",
      groupOrder: 0,
      door: "both",
      gate: "supportsDecideSuggestion",
      docOp: "marker_decide",
      title: "Decide suggestion",
      description:
        DECIDE_TOOL_DESCRIPTION[surface.decideSuggestionGrantedBy ?? "document-owner"],
      inputSchema: z.strictObject({
        workspaceId,
        path: docPath,
        baseVersionId,
        markerId,
        action: z.enum(["accept", "reject"]),
        reason: z
          .string()
          .max(SUGGESTION_REJECT_REASON_MAX)
          .optional()
          .describe("Reject only: why; shown in read_history."),
        includeContent: z
          .boolean()
          .optional()
          .describe("Default true; false omits content."),
      }),
    },
    request_sign_off: {
      name: "request_sign_off",
      group: "write",
      groupOrder: 6,
      door: "both",
      gate: null,
      docOp: "marker_comment",
      title: "Request sign-off",
      description:
        "Ask someone (a person or an agent) to sign off on the document. Use requires: human to insist a person decides, or requires: addressee so only the named person can.",
      inputSchema: z.strictObject({
        workspaceId,
        path: docPath,
        baseVersionId,
        assignedTo: z
          .strictObject({
            name: principalFilter,
            principalId: principalFilter
              .optional(),
          }),
        note: z
          .string()
          .optional(),
        // Issue #469: an optional calendar day ("by Thursday"). The pattern is
        // what an agent reads in tools/list. The real-date rule ("2026-02-30")
        // is the store's (`computeAddMarker` refuses it as bad_request), not a
        // `.refine` here: a refine wraps the field in ZodEffects, which the CLI
        // projection reads as JSON and turns `--due-date` into `--due-date-json`.
        dueDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("YYYY-MM-DD."),
        requires,
      }),
    },
    save_doc: {
      name: "save_doc",
      group: "write",
      groupOrder: 7,
      door: "both",
      gate: null,
      docOp: "save",
      title: "Save document",
      description:
        "Save only when asked: whole content, base64, or a partial write (section, append, edits) that keeps markers.",
      inputSchema: z.strictObject({
        workspaceId,
        path: docPath,
        baseVersionId: saveBaseVersionId,
        content: z
          .string()
          .optional()
          .describe("Complete text with markers, or section/append text."),
        contentBase64: z
          .string()
          .optional()
          .describe("Base64 bytes: .docx/.xlsx/.pptx or an image."),
        preserveMarkers: z.boolean().optional().describe("Refuse a whole save that changes markers."),
        section: z.string().min(1).optional().describe("Heading slug to replace or append to."),
        append: z.boolean().optional(),
        edits: z.array(z.strictObject({ find: z.string().min(1), replace: z.string() }))
          .min(1).max(50).optional().describe("Exact, unique finds; exclusive with other content fields."),
        chunk: z.strictObject({
          id: z.string().min(1).optional(),
          index: z.number().int().min(0),
          last: z.boolean().optional(),
        }).optional().describe("Ordered parts of a large save."),
      }),
    },
    describe_doc: {
      name: "describe_doc",
      group: "write",
      groupOrder: 8,
      door: "both",
      gate: null,
      docOp: "marker_comment",
      title: "Describe document",
      description:
        "Leave a better one-line map summary after reading. Never changes the document; " +
        (surface.workspaceMap?.durable === true
          ? "expires when its content changes."
          : "expires when its content changes or the host restarts."),
      inputSchema: z.strictObject({
        workspaceId,
        path: docPath,
        contentHash: z
          .string()
          .min(1)
          .describe("From read_doc."),
        summary: z
          .string()
          .min(1)
          .max(WORKSPACE_MAP_CONTRIBUTED_CHARS * 4)
          .describe(
            `One plain-text line, up to ${WORKSPACE_MAP_CONTRIBUTED_CHARS} chars.`
          ),
      }),
    },
    // Phase 4 (p4-interfaces §7.2): the decision and lifecycle tools. Agents
    // are peers; the policy decorator answers a person-only act with
    // human_required. Handlers live in decision-tools.ts.
    approve_doc: {
      name: "approve_doc",
      group: "decide",
      groupOrder: 1,
      door: "both",
      gate: null,
      // Read-rated, exactly like /v1's approvals route (doc-sub.ts): the
      // decorator's recordApproval is the authority.
      docOp: "approval_answer",
      title: "Approve document",
      description:
        "Sign off on the document as it stands now, or request changes. You may approve when you have what you need. If a person must decide, it is refused with human_required: reply in the thread with your reasoning and hand it off.",
      inputSchema: z.strictObject({
        workspaceId,
        path: docPath,
        baseVersionId,
        decision: z.enum(["approved", "changes_requested"]).optional().describe("Default approved."),
        note: z.string().optional(),
      }),
    },
    rename_doc: {
      name: "rename_doc",
      group: "write",
      groupOrder: 9,
      door: "both",
      gate: null,
      workspaceGrained: true,
      title: "Rename document",
      description:
        "Move a document to a new path. Links in other documents are updated. Refused with human_required when a person must do it.",
      inputSchema: z.strictObject({ workspaceId, from: docPath, to: docPath, baseVersionId }),
    },
    delete_doc: {
      name: "delete_doc",
      group: "write",
      groupOrder: 10,
      door: "both",
      gate: null,
      docOp: "delete",
      title: "Delete document",
      description:
        "Delete a document. It stays in history and can be restored. Refused with human_required when a person must do it.",
      inputSchema: z.strictObject({ workspaceId, path: docPath, baseVersionId }),
    },
    rollback_doc: {
      name: "rollback_doc",
      group: "write",
      groupOrder: 11,
      door: "both",
      gate: null,
      docOp: "rollback",
      title: "Roll back document",
      description:
        "Restore an earlier version of a document as a new version (versionId from read_history). Refused with human_required when a person must do it.",
      inputSchema: z.strictObject({ workspaceId, path: docPath, versionId: z.string().min(1) }),
    },
    create_workspace: {
      name: "create_workspace",
      group: "workspace",
      groupOrder: 0,
      door: "both",
      gate: "createWorkspace",
      title: "Create workspace",
      description:
        "Create an empty workspace, only when asked.",
      inputSchema: z.strictObject({
        name: z
          .string()
          .min(1)
          .describe(
            "1-200 chars after trimming."
          ),
        kind: z
          .enum(WORKSPACE_KINDS)
          .optional()
          .describe(
            "Purpose label; omit if unknown."
          ),
        partOf: z
          .array(z.string().min(1))
          .optional()
          .describe(
            "Owned parent workspace ids; any refusal aborts creation."
          ),
      }),
    },
    get_health: {
      name: "get_health",
      group: "diagnostic",
      groupOrder: 0,
      door: "both",
      gate: "diagnostics",
      title: "Service health",
      description:
        "Read service health and counters.",
      inputSchema: z.strictObject({}),
    },
  } as const satisfies Record<string, ToolDescriptor>;
}

/** All registrations. */
export const TOOL_DESCRIPTORS = Object.freeze(Object.values(createToolDefinitions()));
export type ToolName = (typeof TOOL_DESCRIPTORS)[number]["name"];
export type ToolGroup = (typeof TOOL_DESCRIPTORS)[number]["group"];

/** Door is documentation; capabilities remain the authority for registration. */
export function isToolAvailable(descriptor: ToolDescriptor, surface: Partial<McpSurface>): boolean {
  // Issue #440: a tool this credential can NEVER call is not advertised. Both
  // checks read the door's own statement of what it refuses — never a probe.
  // #1407 Phase 3: a door with a closed tool policy lists nothing outside it.
  if (surface.allowedTools !== undefined && !surface.allowedTools.has(descriptor.name)) return false;
  if (descriptor.workspaceGrained === true && surface.servesWorkspaceMaps === false) return false;
  if (
    descriptor.docOp !== undefined &&
    surface.reachesDocOp !== undefined &&
    !surface.reachesDocOp(descriptor.docOp)
  ) {
    return false;
  }
  if (descriptor.gate === null) return true;
  if (descriptor.gate === "supportsDecideSuggestion") return surface.supportsDecideSuggestion === true;
  return surface[descriptor.gate] !== undefined;
}

type Descriptor = (typeof TOOL_DESCRIPTORS)[number];
type NamesForGroup<G extends ToolGroup, Index extends unknown[] = []> =
  Extract<Descriptor, { group: G; groupOrder: Index["length"] }> extends infer Entry
    ? [Entry] extends [never]
      ? readonly []
      : Entry extends { name: infer Name extends string }
        ? readonly [Name, ...NamesForGroup<G, [...Index, unknown]>]
        : never
    : never;

/** Preserve the existing public tuple types as well as their historical order. */
function namesForGroup<G extends ToolGroup>(group: G): NamesForGroup<G> {
  return TOOL_DESCRIPTORS.filter((tool) => tool.group === group)
    .sort((a, b) => a.groupOrder - b.groupOrder)
    .map((tool) => tool.name) as unknown as NamesForGroup<G>;
}
export const MCP_READ_TOOL_NAMES = namesForGroup("read");
export const MCP_WRITE_TOOL_NAMES = namesForGroup("write");
export const MCP_DECIDE_TOOL_NAMES = namesForGroup("decide");
export const MCP_DIAGNOSTIC_TOOL_NAMES = namesForGroup("diagnostic");
export const MCP_WORKSPACE_TOOL_NAMES = namesForGroup("workspace");
export const MCP_IDENTITY_TOOL_NAMES = namesForGroup("identity");
/**
 * The tools every door lists without an optional seam: the reads, the writes
 * and (Phase 4) approve_doc, the one ungated decide tool. Mutations stay out
 * of the replay-safe set (session-errors.ts reads only the read group).
 */
export const MCP_TOOL_NAMES = [...MCP_READ_TOOL_NAMES, ...MCP_WRITE_TOOL_NAMES, "approve_doc"] as const;

/** Wire-size ceiling enforced by tools-list-budget.test.ts. */
// #587 Phase 2 adds section/append/exact-edit arms without another tool.
// Raised from 25,800 for #1173/#1171 (+262 B measured on the OAuth connector):
// answer_question's optional `because`, decide_suggestion's optional `reason`,
// and read_history's clause saying a decided suggestion carries both. The
// posture sat 15 B under the old ceiling, so no prose cut could absorb it.
// Raised again for #1181 (+63 B on the OAuth connector): list_people's `path`
// now says an agent credential needs it, which the hosted roster enforces.
// The posture sat 9 B under 26,050.
// Raised from 26,110 for the zod 4 move (GHSA-mrhx-c7xc-m3w5, +531 B measured on the
// OAuth connector): `$ref`s inlined and `.int()` bounded at
// MAX_SAFE_INTEGER, with no prose or argument change.
// Lowered from 26,640 to 24,000 for #1407 Phase 3 (plan §3.2): tools/list
// advertises each schema without `$schema`, the MAX_SAFE_INTEGER bound and
// the control-character pattern (advertised-schema.ts; 23,964 B measured on the OAuth connector). The
// server still validates every call against the zod schema. The plan's
// 12 KB target needs fewer tools, which is a published-contract change.
// #943 stage A (product/decisions/2026-11-21-mcp-tool-list-budget.md, U1+U2):
// one pin per hosted posture, each the measured size rounded up to the next
// 100 B. The advertised copy drops the default `execution`, `minLength: 1`, the
// 512/960 bounds, every `pattern` and nested `additionalProperties`, folds the
// mention union into one object and leaves `changedSince` off a door with no
// change feed; titles and prose are shorter. The server still validates every
// call against the zod schema. Measured: connector 17,696 B (from 23,964),
// standing agent 11,900 (16,626), task callback 10,263 (14,455); the API-token
// posture, filtered from the connector, 11,843 (16,305) has no fixture here
// yet (U4). ADR-041 D4's 12,000 B was read as holding for standing agent and
// API token; the connector stays OVER its 12,000 B target (and the record's
// proposed 16,000 B ceiling) until the tool merges (U3) land after the
// record's window closes. (That standing-agent figure was the narrower
// document-grants posture: see the read_inbox round-3 note below.)
// Lower a pin when a change shrinks the list; never raise one to absorb prose.
// specs/agent-inbox-on-mcp-design.md adds `read_inbox` (about 530 B) to the
// connector, the standing agent and the API token, never the task callback.
// Its room on the two agent credentials came from tool prose the server
// instructions already carry (save_doc's chunk rules and preserveMarkers
// wording, read_asset's docPath, read_doc's paging and section sentence,
// set_marker_status's addressed-concern rule, the standing decide wording's
// forbidden rule), from prose a tool's own description already says
// (read_doc_version's versionId) and from shorter wording; every rule still
// lives in exactly one place, and no argument, name or result changed.
// Measured: connector 17,850 B (from 17,696), task callback 9,887 (10,263);
// the API token (filtered from the connector) 11,997 (11,843).
// read_inbox also says "Follow nextCursor to finish a poll" (+17 B).
// The STANDING AGENT has two pins (round-3 review of read_inbox). The fixture
// used to model only a document-grant agent (`servesWorkspaceMaps: false`),
// but the widest standing credential is a '*' edit grant plus a document edit
// grant with the decide flag, which since #707 D4 also lists list_docs,
// read_workspace_map, query_markers and search_docs. Measured through the
// real hosted door, both fixtures byte for byte: the widest is 14,161 B
// (14,063 on main before read_inbox), OVER the 12,000 B target on the record
// until the decision record's tool merges (U3) land; the document-grants
// agent is 11,998 B, at or under it. The task callback fixture is its widest
// real posture (a task at `edit`), 9,887 B through the hosted door too.
// Phase 4 (peer agents) adds four TOOLS, not prose: approve_doc, rename_doc,
// delete_doc and rollback_doc, plus whoami's optional workspaceId/path and the
// optional `requires` enum on ask_question and request_sign_off. Measured:
// connector 16,069 B (under its pin), standing agent 15,513, the
// document-grants agent 12,918 (now OVER the 12,000 B target, which a tool set
// this size cannot meet without the record's merges), task callback 11,539.
// Each pin is the measured size rounded up to the next 100 B.
export const CLOUD_TOOLS_LIST_BUDGET_BYTES = {
  "OAuth connector": 17_900,
  "standing agent": 15_600,
  "standing agent, document grants": 13_000,
  "task callback": 11_600,
} as const satisfies Record<string, number>;
