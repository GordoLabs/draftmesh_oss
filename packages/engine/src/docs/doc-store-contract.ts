// ---------------------------------------------------------------------------
// DocStore contract suite (CWEB-001 AC2, extended for CWEB-002).
//
// Behavior every DocStore implementation must share, expressed as
// framework-neutral cases (plain throws, no vitest dependency) so each
// implementation's own test file can run them under its harness:
//
//   import { docStoreContractCases } from "@draftmesh/engine/docs/doc-store-contract";
//   describe("MyDocStore contract", () => {
//     for (const c of docStoreContractCases()) it(c.name, () => c.run(makeContext));
//   });
//
// `makeContext` must return a FRESH, empty store per call (a new temp
// workspace for FsDocStore; a new backend workspace for BackendDocStore).
//
// Slices (CWEB-002): every case is tagged "read" or "write".
//   - A full implementation (FsDocStore) runs docStoreContractCases() — all
//     cases, seeded exclusively through the store's own save path.
//   - A read-only implementation (CWEB-002's BackendDocStore, whose write
//     ops honestly 501 until CWEB-004) runs
//     docStoreContractCases({ slice: "read" }) and MUST supply
//     `context.seed` — an out-of-band per-path version appender (e.g. a
//     direct backend commit, standing in for a sync push) — since the store
//     surface itself cannot create content yet. Write-slice cases never use
//     seed: they pin the save/rollback/marker semantics themselves.
//
// Deliberately thin: this pins the cross-implementation wire semantics
// (create/read round-trip, staleness codes, history/version reads, rollback-
// as-new-version, principal-stamped markers) — exhaustive edge behavior stays
// in each implementation's own suites.
// ---------------------------------------------------------------------------

import type { ApprovalPayload, ApprovalRequestPayload, CommentPayload } from "@draftmesh/contracts";
import { maxDocBytesForPath } from "@draftmesh/contracts";
import { binaryContentHash } from "./content-hash.js";
import type {
  AddMarkerBody,
  BinaryReadResult,
  DeletedFilesPage,
  DocPrincipal,
  DocResult,
  DocStore,
  ReadResult,
  RestoreDeletedResult,
  TextReadResult,
} from "./doc-store.js";

/**
 * One commit an implementation EMITTED on its commit-event seam, as the
 * contract needs to see it (issue #226 invariant 13). `mintedMarkers` is the
 * receipt the decision audit tap classifies "verified" on; the contract
 * asserts it is present on the two mint paths and absent on a plain save.
 */
export interface ObservedCommit {
  paths: readonly string[];
  mintedMarkers?: readonly { path: string; markerId: string; type: string }[];
}

export interface DocStoreContractContext {
  store: DocStore;
  principal: DocPrincipal;
  /**
   * Commit observation (issue #226): every commit the store has emitted since
   * this context was made, oldest first. Optional because not every
   * implementation HAS a commit event — `FsDocStore` publishes none, so the
   * local harness supplies nothing and the receipt case has nothing to
   * assert there. An implementation that does emit commits MUST supply this,
   * or the one case that pins the verified class's boundary runs vacuously.
   */
  observedCommits?: () => readonly ObservedCommit[];
  /**
   * Out-of-band seeding for read-only implementations: append a new version
   * of `path` whose content is exactly `content` (a string for text docs,
   * exact bytes for binary docs — issue #139), returning the new versionId.
   * When absent (full implementations), read-slice cases seed via the store's
   * own save path.
   */
  seed?: (path: string, content: string | Uint8Array) => Promise<{ versionId: string }>;
  /**
   * The per-file cap the store was built with — required by the binary
   * slice's over-cap case (issue #139 I5), optional for read/write-only runs.
   */
  maxDocumentBytes?: number;
  /**
   * A path this implementation will never LIST — the write gate's subject.
   * Supplied per store rather than fixed here because the two hosts scope
   * documents differently: `.markdown` is listable on the local host and not
   * on the cloud one (ADR-013's "listable ⊃ syncable"), so a single shared
   * example would prove the gate for only one of them. Defaults to a path
   * neither host lists.
   */
  unlistablePath?: string;
  /**
   * Issue #1648: the store answers a write against a deleted file with
   * `staleReason: "document_deleted"` (the hosted store's
   * `documentDeletedReason` option). Absent or false, the delete cases
   * expect today's `document_moved` there — the option's default.
   */
  documentDeletedReason?: boolean;
  /**
   * Issue #1648 (specs/document-delete-design.md D10, D11, I6): a second view
   * of the SAME workspace as `store`, for a caller OUTSIDE the set allowed to
   * read deleted files (the hosted store's `tombstoneReads: false`). Absent,
   * the case that needs it passes vacuously.
   */
  walledReader?: DocStore;
}

/** Neither host lists a `.txt`. */
const DEFAULT_UNLISTABLE_PATH = "notes.txt";

/** ZIP-shaped, deliberately NON-UTF-8 bytes (PK magic + invalid sequences). */
const ZIP_BYTES = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x0d, 0x0a, 0x89, 0xff, 0xfe, 0x00, 0x01, 0x7f]);

export type MakeDocStoreContext = () => Promise<DocStoreContractContext>;

export type DocStoreSlice = "read" | "write" | "binary";

export interface DocStoreContractCase {
  name: string;
  slice: DocStoreSlice;
  run(make: MakeDocStoreContext): Promise<void>;
}

function assert(cond: boolean, msg: string): asserts cond {
  if (!cond) throw new Error(`doc-store contract: ${msg}`);
}

function unwrap<T>(result: DocResult<T>, what: string): T {
  assert(result.ok, `${what} failed: ${result.ok ? "" : JSON.stringify(result.error)}`);
  return result.value;
}

/** Unwrap a read that MUST be a text document (issue #139 union narrowing). */
function unwrapText(result: DocResult<ReadResult>, what: string): TextReadResult {
  const value = unwrap(result, what);
  assert(value.encoding === "text", `${what}: expected a text read, got ${value.encoding}`);
  return value;
}

/** Unwrap a read that MUST be a binary document (issue #139 union narrowing). */
function unwrapBinary(result: DocResult<ReadResult>, what: string): BinaryReadResult {
  const value = unwrap(result, what);
  assert(value.encoding === "binary", `${what}: expected a binary read, got ${value.encoding}`);
  return value;
}

function expectError<T>(result: DocResult<T>, code: string, what: string): void {
  assert(!result.ok, `${what}: expected error ${code}, got ok`);
  if (!result.ok) {
    assert(result.error.code === code, `${what}: expected ${code}, got ${result.error.code}`);
  }
}

/**
 * Issue #1582: a stale write's 412 says why (`staleReason`) and which version
 * the workspace is on (`currentVersionId`, the head a read reports). A store
 * never names the mover itself (`movedBy` is the hosted resolver's, from the
 * caller's own History), and an unknown base never carries one.
 *
 * `strict: false` is for a case another, simpler store also runs (the engine's
 * memory-entry fake runs the remove case): there an unclassified 412 passes,
 * but a classified one must still be right.
 */
function expectStale<T>(
  result: DocResult<T>,
  want: { staleReason: "document_moved" | "workspace_moved" | "base_unknown" | "document_deleted"; currentVersionId: string },
  what: string,
  strict = true
): void {
  expectError(result, "precondition_failed", what);
  if (result.ok) return;
  const error = result.error;
  assert(error.movedBy === undefined, `${what}: a store must never set movedBy`);
  if (!strict && error.staleReason === undefined) return;
  assert(
    error.staleReason === want.staleReason,
    `${what}: expected staleReason ${want.staleReason}, got ${String(error.staleReason)}`
  );
  assert(
    error.currentVersionId === want.currentVersionId,
    `${what}: expected currentVersionId ${want.currentVersionId}, got ${String(error.currentVersionId)}`
  );
}

/**
 * A refusal that must NAME its rule (issue #454): the code, plus a non-empty
 * string `detail` — a bare `bad_request` leaves an agent unable to tell a
 * wrong path from a broken door. Returns the detail for further assertions.
 */
function expectDetailedError<T>(result: DocResult<T>, code: string, what: string): string {
  expectError(result, code, what);
  const detail = result.ok ? undefined : result.error.detail;
  assert(
    typeof detail === "string" && detail.length > 0,
    `${what}: expected a ${code} whose detail names the rule, got ${JSON.stringify(result)}`
  );
  return detail as string;
}

/**
 * Seed one version of `path`: through `ctx.seed` when the implementation is
 * read-only, else through the store's own save path (create when the doc is
 * absent, base-carrying overwrite when it already exists).
 */
async function seedDoc(
  ctx: DocStoreContractContext,
  path: string,
  content: string
): Promise<{ versionId: string }> {
  if (ctx.seed !== undefined) {
    return ctx.seed(path, content);
  }
  const current = await ctx.store.read(path);
  const baseVersionId = current.ok ? current.value.versionId : "";
  return unwrap(
    await ctx.store.save(path, { content, baseVersionId }, ctx.principal),
    `seed save ${path}`
  );
}

/**
 * Issue #1648: the delete surface of a store that has all of it — `remove`,
 * `restoreDeleted` and `listDeleted` — bound, or null when any is absent (the
 * delete cases then pass vacuously, as the `remove` case does).
 */
function deleteSurface(store: DocStore): {
  remove: (path: string, baseVersionId: string) => Promise<DocResult<{ versionId: string }>>;
  restore: (path: string) => Promise<DocResult<RestoreDeletedResult>>;
  listDeleted: (pageSize: number, cursor: string | null) => Promise<DocResult<DeletedFilesPage>>;
} | null {
  const { remove, restoreDeleted, listDeleted } = store;
  if (remove === undefined || restoreDeleted === undefined || listDeleted === undefined) return null;
  return {
    remove: remove.bind(store),
    restore: restoreDeleted.bind(store),
    listDeleted: (pageSize, cursor) => listDeleted.call(store, { pageSize, cursor }),
  };
}

/** Where a marker quoting `quote` is spliced: the end of its first occurrence in `text`. */
function endOf(text: string, quote: string): number {
  const at = text.indexOf(quote);
  assert(at >= 0, `quote ${JSON.stringify(quote)} not in the document`);
  return at + quote.length;
}

export function docStoreContractCases(
  opts?: { slice?: "full" | "read" }
): readonly DocStoreContractCase[] {
  const cases: readonly DocStoreContractCase[] = [
    {
      name: "create then read round-trips content and a stable versionId",
      slice: "read",
      run: async (make) => {
        const ctx = await make();
        const saved = await seedDoc(ctx, "plan.md", "hello\n");
        assert(saved.versionId.length > 0, "create must return a non-empty versionId");
        const read = unwrapText(await ctx.store.read("plan.md"), "read");
        assert(read.content === "hello\n", `read content mismatch: ${JSON.stringify(read.content)}`);
        assert(read.path === "plan.md", `read path mismatch: ${read.path}`);
        assert(read.versionId === saved.versionId, "read versionId must equal the created versionId");
        assert(read.markers.length === 0, "fresh doc must carry no markers");
        assert(read.contentHash.length > 0, "read must carry a contentHash");
      },
    },
    {
      name: "read of an unknown path is not_found",
      slice: "read",
      run: async (make) => {
        const ctx = await make();
        expectError(await ctx.store.read("missing.md"), "not_found", "read missing");
      },
    },
    {
      name: "list returns saved markdown docs sorted by path, nextCursor null when complete",
      slice: "read",
      run: async (make) => {
        const ctx = await make();
        await seedDoc(ctx, "b.md", "b\n");
        await seedDoc(ctx, "a.md", "a\n");
        const page = unwrap(await ctx.store.list({ pageSize: 10, cursor: null }), "list");
        const paths = page.docs.map((d) => d.path);
        assert(
          JSON.stringify(paths) === JSON.stringify(["a.md", "b.md"]),
          `list must be path-sorted: ${JSON.stringify(paths)}`
        );
        assert(page.nextCursor === null, "complete list must have a null nextCursor");
      },
    },
    {
      name: "save over an existing doc: empty base is base_required, unknown base is precondition_failed, current base succeeds",
      slice: "write",
      run: async (make) => {
        const { store, principal } = await make();
        const v1 = unwrap(
          await store.save("plan.md", { content: "v1\n", baseVersionId: "" }, principal),
          "create save"
        );
        expectError(
          await store.save("plan.md", { content: "v2\n", baseVersionId: "" }, principal),
          "base_required",
          "empty-base overwrite"
        );
        // Issue #1582: a base that names no version of the workspace is its
        // own reason, not "the document changed".
        expectStale(
          await store.save("plan.md", { content: "v2\n", baseVersionId: "no-such-version" }, principal),
          { staleReason: "base_unknown", currentVersionId: v1.versionId },
          "stale-base overwrite"
        );
        const v2 = unwrap(
          await store.save("plan.md", { content: "v2\n", baseVersionId: v1.versionId }, principal),
          "current-base overwrite"
        );
        assert(v2.versionId !== v1.versionId, "a content change must produce a new versionId");
        // …and a real base the document moved past is `document_moved`, with
        // the head a read reports.
        expectStale(
          await store.save("plan.md", { content: "v3\n", baseVersionId: v1.versionId }, principal),
          { staleReason: "document_moved", currentVersionId: v2.versionId },
          "moved-base overwrite"
        );
        const read = unwrap(await store.read("plan.md"), "read after the refusal");
        assert(read.versionId === v2.versionId, "currentVersionId must be the head a read reports");
      },
    },
    {
      // A store must never accept a write it will then refuse to show: a
      // document created at an unlistable path is invisible in the Files
      // surface forever. The scope predicate is per host (local lists
      // `.markdown`, the cloud sync scope does not), so the example path
      // comes from the context — the invariant is shared, the vocabulary is
      // each store's own.
      name: "a write to a path the store will not list is refused with bad_request; an unsafe path with not_found",
      slice: "write",
      run: async (make) => {
        const ctx = await make();
        const unlistable = ctx.unlistablePath ?? DEFAULT_UNLISTABLE_PATH;
        expectDetailedError(
          await ctx.store.save(unlistable, { content: "hi\n", baseVersionId: "" }, ctx.principal),
          "bad_request",
          `create at unlistable path ${unlistable}`
        );
        const page = unwrap(await ctx.store.list({ pageSize: 50, cursor: null }), "list after refusal");
        assert(
          !page.docs.some((d) => d.path === unlistable),
          `a refused write must leave nothing to list: ${JSON.stringify(page.docs.map((d) => d.path))}`
        );

        // Unsafe paths are refused as not_found — an escape attempt learns
        // nothing about what the store holds. `.git` segments are included
        // because path confinement alone accepts them: they resolve INSIDE
        // the workspace root.
        for (const unsafe of ["../escape.md", ".git/config"]) {
          expectError(
            await ctx.store.save(unsafe, { content: "hi\n", baseVersionId: "" }, ctx.principal),
            "not_found",
            `create at unsafe path ${unsafe}`
          );
        }
      },
    },
    {
      name: "history lists versions newest-first and readVersion returns each version's content",
      slice: "read",
      run: async (make) => {
        const ctx = await make();
        const v1 = await seedDoc(ctx, "plan.md", "v1\n");
        const v2 = await seedDoc(ctx, "plan.md", "v2\n");
        const history = unwrap(await ctx.store.history("plan.md", { pageSize: 10, cursor: null }), "history");
        assert(history.items.length === 2, `expected 2 history items, got ${history.items.length}`);
        assert(history.items[0]!.versionId === v2.versionId, "history must be newest-first");
        assert(history.items[1]!.versionId === v1.versionId, "history must include the create version");
        const old = unwrap(await ctx.store.readVersion("plan.md", v1.versionId), "readVersion v1");
        assert(old.encoding === "text", "readVersion of a text doc must be text-encoded");
        assert(old.content === "v1\n", `readVersion must return the prior bytes: ${JSON.stringify(old.content)}`);
      },
    },
    {
      // Issue #1186 (spec D11): the export record numbers a decision through
      // this door. Newest first, like `history()` and `docVersionIds`, and
      // `complete` because the walk reached the create; the text flags are
      // present only when asked, and a marker-only write is not a text change.
      name: "versionIds lists the document's own versions newest-first, complete, with text flags on request",
      slice: "read",
      run: async (make) => {
        const ctx = await make();
        assert(ctx.store.versionIds !== undefined, "store must implement versionIds (issue #1186)");
        const v1 = await seedDoc(ctx, "plan.md", "# Plan\n\nv1 text\n");
        await seedDoc(ctx, "other.md", "unrelated\n");
        const v2 = await seedDoc(ctx, "plan.md", "# Plan\n\nv2 text\n");
        const v3 = await seedDoc(
          ctx,
          "plan.md",
          '# Plan\n\nv2 text\n<!-- @draftmesh{"type":"comment","id":"c-01HZXK7M2QW9RT5Y8N3P6B4VCA","author":"Ada","payload":{"text":"note"}} -->\n'
        );
        const plain = unwrap(await ctx.store.versionIds("plan.md"), "versionIds");
        assert(
          JSON.stringify(plain.ids) === JSON.stringify([v3.versionId, v2.versionId, v1.versionId]),
          `versionIds must list this document's versions newest-first: ${JSON.stringify(plain.ids)}`
        );
        assert(plain.complete === true, "a short history must be complete");
        assert(plain.text === undefined, "text flags are absent unless asked");
        const flagged = unwrap(await ctx.store.versionIds("plan.md", { classifyText: true }), "versionIds classified");
        assert(
          JSON.stringify(flagged.text) === JSON.stringify([false, true, true]),
          `a marker-only write is not a text change: ${JSON.stringify(flagged.text)}`
        );
        expectError(await ctx.store.versionIds("never.md"), "not_found", "versionIds of an unknown path");
      },
    },
    {
      name: "rollback restores a prior version's content as a NEW version (history never rewritten)",
      slice: "write",
      run: async (make) => {
        const { store, principal } = await make();
        const v1 = unwrap(
          await store.save("plan.md", { content: "v1\n", baseVersionId: "" }, principal),
          "create save"
        );
        const v2 = unwrap(
          await store.save("plan.md", { content: "v2\n", baseVersionId: v1.versionId }, principal),
          "second save"
        );
        const outcome = unwrap(await store.rollback("plan.md", v1.versionId), "rollback");
        assert(outcome.kind === "restored", `expected restored, got ${outcome.kind}`);
        const read = unwrapText(await store.read("plan.md"), "read after rollback");
        assert(read.content === "v1\n", "rollback must restore the prior content");
        assert(
          read.versionId !== v1.versionId && read.versionId !== v2.versionId,
          "rollback must append a NEW version, not reuse an old versionId"
        );
      },
    },
    {
      name: "addMarker stamps the calling principal and the marker round-trips on read",
      slice: "write",
      run: async (make) => {
        const { store, principal } = await make();
        const v1 = unwrap(
          await store.save("plan.md", { content: "alpha beta\n", baseVersionId: "" }, principal),
          "create save"
        );
        const added = unwrap(
          await store.addMarker(
            "plan.md",
            {
              baseVersionId: v1.versionId,
              type: "comment",
              anchor: { quote: "alpha beta", spliceByteOffset: 10 },
              payload: { text: "looks good" },
            },
            principal
          ),
          "addMarker"
        );
        assert(added.marker.author === principal.displayName, "marker author must be the principal's display name");
        assert(added.marker.principalId === principal.principalId, "marker must carry the principal's id");
        const read = unwrapText(await store.read("plan.md"), "read after addMarker");
        assert(read.markers.length === 1, `expected 1 marker, got ${read.markers.length}`);
        const marker = read.markers[0]!;
        assert(marker.id === added.marker.id, "marker id must round-trip");
        assert((marker.payload as CommentPayload).text === "looks good", "comment text must round-trip");
      },
    },
    // -----------------------------------------------------------------------
    // Per-call principal attribution (CWEB-003): every authored artifact must
    // carry the principal PASSED to the call — never a process-wide identity.
    // The same store must attribute two different principals distinctly, which
    // is what makes the cloud host's per-request session principal work.
    // -----------------------------------------------------------------------
    {
      name: "authored artifacts carry the per-call principal, distinctly for two principals",
      slice: "write",
      run: async (make) => {
        const { store, principal } = await make();
        const other: DocPrincipal = {
          principalId: "other-principal-id",
          displayName: "Other User",
          email: "other@example.com",
          principalKind: "user",
        };
        const v1 = unwrap(
          await store.save("plan.md", { content: "alpha beta gamma\n", baseVersionId: "" }, principal),
          "create save"
        );
        const first = unwrap(
          await store.addMarker(
            "plan.md",
            {
              baseVersionId: v1.versionId,
              type: "comment",
              anchor: { quote: "alpha", spliceByteOffset: 5 },
              payload: { text: "mine" },
            },
            principal
          ),
          "addMarker principal A"
        );
        const second = unwrap(
          await store.addMarker(
            "plan.md",
            {
              baseVersionId: first.versionId,
              type: "comment",
              anchor: { quote: "beta", spliceByteOffset: 10 },
              payload: { text: "theirs" },
            },
            other
          ),
          "addMarker principal B"
        );
        assert(first.marker.author === principal.displayName, "first marker must carry principal A's display name");
        assert(first.marker.principalId === principal.principalId, "first marker must carry principal A's id");
        assert(second.marker.author === other.displayName, "second marker must carry principal B's display name");
        assert(second.marker.principalId === other.principalId, "second marker must carry principal B's id");
      },
    },
    {
      name: "recordApproval stamps the calling principal on the approval record",
      slice: "write",
      run: async (make) => {
        const { store, principal } = await make();
        const v1 = unwrap(
          await store.save("plan.md", { content: "alpha beta\n", baseVersionId: "" }, principal),
          "create save"
        );
        const approved = unwrap(
          await store.recordApproval(
            "plan.md",
            { decision: "approved", baseVersionId: v1.versionId },
            principal
          ),
          "recordApproval"
        );
        const mine = approved.approvals.find((a) => a.principalId === principal.principalId);
        assert(mine !== undefined, "approval record must carry the calling principal's id");
        assert(mine.author === principal.displayName, "approval record must carry the calling principal's display name");
      },
    },
    // -----------------------------------------------------------------------
    // Issue #226 — verified approvals. Who a sign-off REQUEST may be stamped
    // as (spec §4, invariant 7), the approval route's standing refusal of a
    // wire author (invariant 8), and where the mint RECEIPT comes from
    // (invariant 13). All three run on both stores: the point of putting them
    // here is that the two hosts cannot drift on the boundary the ledger's
    // verified class rests on.
    // -----------------------------------------------------------------------
    {
      // Phase 4 (inverting issue #1170): a person OR an agent may be asked to
      // sign off — the kind-hinted ref, and an agent asking ITSELF (its
      // self-naming stamp is kept by `markerAuthorInput`).
      name: "addMarker approval_request addressed to an agent is accepted (Phase 4, #1170 lifted)",
      slice: "write",
      run: async (make) => {
        const { store, principal } = await make();
        const v1 = unwrap(
          await store.save("plan.md", { content: "alpha beta\n", baseVersionId: "" }, principal),
          "create save"
        );
        const request = {
          type: "approval_request" as const,
          anchor: { quote: "", spliceByteOffset: 0 },
          payload: {},
        };
        const hinted = unwrap(
          await store.addMarker(
            "plan.md",
            {
              ...request,
              baseVersionId: v1.versionId,
              assignedTo: { name: "Sprocket", principalId: "01SPROCKET", principalKind: "agent" },
            },
            principal
          ),
          "request addressed to an agent-hinted ref"
        );
        assert(hinted.marker.assignedTo?.principalId === "01SPROCKET", "the agent addressee must be kept");
        const self = unwrap(
          await store.addMarker(
            "plan.md",
            {
              ...request,
              baseVersionId: hinted.versionId,
              assignedTo: { name: principal.displayName, principalId: principal.principalId },
              author: principal.displayName,
              principalKind: "agent",
              principalId: principal.principalId,
            },
            principal
          ),
          "an agent's request addressed to itself"
        );
        const read = unwrapText(await store.read("plan.md"), "read after requests");
        const ids = read.markers.filter((m) => m.type === "approval_request").map((m) => m.id);
        assert(ids.includes(hinted.marker.id) && ids.includes(self.marker.id), "both requests must round-trip");
      },
    },
    {
      name: "addMarker requires human/addressee round-trips (Phase 4)",
      slice: "write",
      run: async (make) => {
        const { store, principal } = await make();
        const v1 = unwrap(
          await store.save("plan.md", { content: "alpha beta\n", baseVersionId: "" }, principal),
          "create save"
        );
        const asked = unwrap(
          await store.addMarker(
            "plan.md",
            {
              baseVersionId: v1.versionId,
              type: "question",
              anchor: { quote: "alpha", spliceByteOffset: endOf("alpha beta\n", "alpha") },
              payload: { prompt: "Ship it?" },
              requires: "human",
            },
            principal
          ),
          "question requires human"
        );
        assert(asked.marker.requires === "human", "the answer must carry requires human");
        const requested = unwrap(
          await store.addMarker(
            "plan.md",
            {
              baseVersionId: asked.versionId,
              type: "approval_request",
              anchor: { quote: "", spliceByteOffset: 0 },
              payload: {},
              assignedTo: { name: "Alice", principalId: "01ALICEHUMAN" },
              requires: "addressee",
            },
            principal
          ),
          "approval_request requires addressee"
        );
        assert(requested.marker.requires === "addressee", "the answer must carry requires addressee");
        const read = unwrapText(await store.read("plan.md"), "read after requires");
        const q = read.markers.find((m) => m.id === asked.marker.id);
        const r = read.markers.find((m) => m.id === requested.marker.id);
        assert(q?.requires === "human", `persisted question must carry requires human, got ${JSON.stringify(q?.requires)}`);
        assert(r?.requires === "addressee", `persisted request must carry requires addressee, got ${JSON.stringify(r?.requires)}`);
      },
    },
    {
      name: "addMarker requires shape refusals are bad_request with a detail and write nothing (Phase 4)",
      slice: "write",
      run: async (make) => {
        const { store, principal } = await make();
        const v1 = unwrap(
          await store.save("plan.md", { content: "alpha beta\n", baseVersionId: "" }, principal),
          "create save"
        );
        const anchor = { quote: "alpha", spliceByteOffset: endOf("alpha beta\n", "alpha") };
        const bodies: Array<[string, AddMarkerBody]> = [
          [
            "requires on a comment",
            { baseVersionId: v1.versionId, type: "comment", anchor, payload: { text: "hi" }, requires: "human" },
          ],
          [
            "addressee with no addressee",
            { baseVersionId: v1.versionId, type: "question", anchor, payload: { prompt: "?" }, requires: "addressee" },
          ],
          [
            "addressee addressed to agent-x",
            {
              baseVersionId: v1.versionId,
              type: "approval_request",
              anchor: { quote: "", spliceByteOffset: 0 },
              payload: {},
              assignedTo: { name: "X", principalId: "agent-x" },
              requires: "addressee",
            },
          ],
          [
            "human addressed to agent-x",
            {
              baseVersionId: v1.versionId,
              type: "approval_request",
              anchor: { quote: "", spliceByteOffset: 0 },
              payload: {},
              assignedTo: { name: "X", principalId: "agent-x" },
              requires: "human",
            },
          ],
        ];
        for (const [what, body] of bodies) {
          expectDetailedError(await store.addMarker("plan.md", body, principal), "bad_request", what);
        }
        const read = unwrapText(await store.read("plan.md"), "read after refusals");
        assert(read.versionId === v1.versionId, "a refused requires must write nothing");
        assert(read.content === "alpha beta\n", "a refused requires must leave the bytes alone");
      },
    },
    {
      name: "patchMarker requires: raise, lift (key gone), and an invalid value is bad_request (Phase 4)",
      slice: "write",
      run: async (make) => {
        const { store, principal } = await make();
        const v1 = unwrap(
          await store.save("plan.md", { content: "alpha beta\n", baseVersionId: "" }, principal),
          "create save"
        );
        const asked = unwrap(
          await store.addMarker(
            "plan.md",
            {
              baseVersionId: v1.versionId,
              type: "question",
              anchor: { quote: "alpha", spliceByteOffset: endOf("alpha beta\n", "alpha") },
              payload: { prompt: "Ship it?" },
              requires: "human",
            },
            principal
          ),
          "question requires human"
        );
        const raised = unwrap(
          await store.patchMarker(
            "plan.md",
            asked.marker.id,
            {
              baseVersionId: asked.versionId,
              requires: "addressee",
              assignedTo: { name: "Alice", principalId: "01ALICEHUMAN" },
            },
            principal
          ),
          "raise to addressee"
        );
        assert(raised.marker.requires === "addressee", "raise must answer requires addressee");
        const invalid = await store.patchMarker(
          "plan.md",
          asked.marker.id,
          { baseVersionId: raised.versionId, requires: "robots" as unknown as "human" },
          principal
        );
        expectDetailedError(invalid, "bad_request", "an invalid requires");
        const lifted = unwrap(
          await store.patchMarker(
            "plan.md",
            asked.marker.id,
            { baseVersionId: raised.versionId, requires: null },
            principal
          ),
          "lift requires"
        );
        assert(lifted.marker.requires === undefined, "lift must answer no requires");
        const read = unwrapText(await store.read("plan.md"), "read after lift");
        assert(read.versionId === lifted.versionId, "the invalid patch must have written nothing");
        assert(!read.content.includes('"requires"'), "a lifted requires must leave no key in the bytes");
      },
    },
    {
      name: "addMarker approval_request ignores a wire stamp naming ANOTHER principal — the ask is attributed to the credential (issue #226 §4)",
      slice: "write",
      run: async (make) => {
        const { store, principal } = await make();
        const v1 = unwrap(
          await store.save("plan.md", { content: "alpha beta\n", baseVersionId: "" }, principal),
          "create save"
        );
        const added = unwrap(
          await store.addMarker(
            "plan.md",
            {
              baseVersionId: v1.versionId,
              type: "approval_request",
              anchor: { quote: "", spliceByteOffset: 0 },
              payload: {},
              assignedTo: { name: "Reviewer" },
              // The forgery: a request stamped as somebody else, through the
              // one route that used to forward these fields for every type.
              author: "Dana Whitfield",
              principalKind: "user",
              principalId: "someone-else-entirely",
            },
            principal
          ),
          "addMarker approval_request with a foreign stamp"
        );
        assert(
          added.marker.author === principal.displayName,
          `request must be stamped with the caller's display name, got ${JSON.stringify(added.marker.author)}`
        );
        assert(
          added.marker.principalId === principal.principalId,
          `request must carry the caller's principal id, got ${JSON.stringify(added.marker.principalId)}`
        );
        assert(added.marker.principalKind === "user", "request must carry the caller's kind");
        // Ignored, not rejected — and the persisted bytes agree with the answer.
        const read = unwrapText(await store.read("plan.md"), "read after request");
        const persisted = read.markers.find((m) => m.id === added.marker.id);
        assert(persisted !== undefined, "request must round-trip");
        assert(persisted.principalId === principal.principalId, "persisted request must carry the caller's id");
        assert(persisted.author === principal.displayName, "persisted request must carry the caller's name");
      },
    },
    {
      name: "addMarker approval_request keeps a wire stamp that names the calling principal ITSELF — the MCP shim's shape (issue #226 §4)",
      slice: "write",
      run: async (make) => {
        const { store, principal } = await make();
        const v1 = unwrap(
          await store.save("plan.md", { content: "alpha beta\n", baseVersionId: "" }, principal),
          "create save"
        );
        // `request_sign_off` sends `authorFields(identity)` next to
        // `agentWritePrincipal(identity)`: the SAME principal id and the SAME
        // display name in both places, with the agent kind on the wire. That
        // is the caller describing itself, not a forgery, and it is what keeps
        // an agent's ask wearing the agent badge.
        const added = unwrap(
          await store.addMarker(
            "plan.md",
            {
              baseVersionId: v1.versionId,
              type: "approval_request",
              anchor: { quote: "", spliceByteOffset: 0 },
              payload: {},
              assignedTo: { name: "Reviewer" },
              author: principal.displayName,
              principalKind: "agent",
              principalId: principal.principalId,
            },
            principal
          ),
          "addMarker approval_request self-named"
        );
        assert(added.marker.author === principal.displayName, "a self-naming wire author must be kept");
        assert(added.marker.principalKind === "agent", "a self-naming wire kind must be kept");
        assert(added.marker.principalId === principal.principalId, "the id is the caller's either way");
        // The name half of the rule: the caller's own id does NOT license a
        // different display name — the sign-off email prints `author`, so a
        // smuggled name would put someone else's name on the ask.
        const renamed = unwrap(
          await store.addMarker(
            "plan.md",
            {
              baseVersionId: added.versionId,
              type: "approval_request",
              anchor: { quote: "", spliceByteOffset: 0 },
              payload: {},
              assignedTo: { name: "Reviewer" },
              author: "Dana Whitfield",
              principalKind: "user",
              principalId: principal.principalId,
            },
            principal
          ),
          "addMarker approval_request self id, foreign name"
        );
        assert(
          renamed.marker.author === principal.displayName,
          `a self-naming id must not carry someone else's name, got ${JSON.stringify(renamed.marker.author)}`
        );
        assert(renamed.marker.principalId === principal.principalId, "still the caller's id");
        // And the rule is scoped to REQUESTS: a comment keeps the agent path
        // exactly as before, foreign id included (IDENT-005).
        const comment = unwrap(
          await store.addMarker(
            "plan.md",
            {
              baseVersionId: renamed.versionId,
              type: "comment",
              anchor: { quote: "alpha", spliceByteOffset: 5 },
              payload: { text: "from an agent" },
              author: "Reviewer Bot",
              principalKind: "agent",
              principalId: "agent-reviewer-bot",
            },
            principal
          ),
          "addMarker comment on the agent path"
        );
        assert(comment.marker.author === "Reviewer Bot", "comment keeps the wire author");
        assert(comment.marker.principalId === "agent-reviewer-bot", "comment keeps the wire principal id");
      },
    },
    {
      name: "recordApproval ignores a wire author outright — regression guard on D5/AC7 (issue #226 invariant 8)",
      slice: "write",
      run: async (make) => {
        const { store, principal } = await make();
        const v1 = unwrap(
          await store.save("plan.md", { content: "alpha beta\n", baseVersionId: "" }, principal),
          "create save"
        );
        // ApprovalBody has no author fields on the type; a caller that smuggles
        // them in anyway (a hand-built wire body) must find them ignored.
        const smuggled = {
          decision: "approved",
          baseVersionId: v1.versionId,
          author: "Dana Whitfield",
          principalKind: "user",
          principalId: "someone-else-entirely",
        } as unknown as Parameters<DocStore["recordApproval"]>[1];
        const approved = unwrap(await store.recordApproval("plan.md", smuggled, principal), "recordApproval");
        assert(
          approved.approvals.every((a) => a.principalId !== "someone-else-entirely"),
          "no approval record may carry the smuggled principal id"
        );
        const mine = approved.approvals.find((a) => a.principalId === principal.principalId);
        assert(mine !== undefined, "the record must carry the calling principal's id");
        assert(mine.author === principal.displayName, "the record must carry the calling principal's name");
      },
    },
    {
      name: "a mint receipt is emitted by recordApproval and addMarker only — a plain save of bytes that already contain an approval emits NONE (issue #226 invariant 13)",
      slice: "write",
      run: async (make) => {
        const ctx = await make();
        const { store, principal } = ctx;
        // No commit event, no receipt to leak: the local store publishes no
        // commits at all (see DocStoreContractContext.observedCommits).
        if (ctx.observedCommits === undefined) return;
        const observed = ctx.observedCommits;
        const last = (): ObservedCommit => {
          const all = observed();
          const commit = all[all.length - 1];
          assert(commit !== undefined, "expected at least one observed commit");
          return commit;
        };
        const receiptsOf = (c: ObservedCommit): readonly { path: string; markerId: string; type: string }[] =>
          c.mintedMarkers ?? [];

        const v1 = unwrap(
          await store.save("plan.md", { content: "alpha beta\n", baseVersionId: "" }, principal),
          "create save"
        );
        assert(receiptsOf(last()).length === 0, "a create save must carry no receipt");

        // The approval route: exactly one receipt, for THIS path and THIS id.
        const approved = unwrap(
          await store.recordApproval("plan.md", { decision: "approved", baseVersionId: v1.versionId }, principal),
          "recordApproval"
        );
        const mine = approved.approvals.find((a) => a.principalId === principal.principalId);
        assert(mine !== undefined, "approval record must exist");
        const approvalReceipts = receiptsOf(last());
        assert(
          approvalReceipts.length === 1 &&
            approvalReceipts[0]!.path === "plan.md" &&
            approvalReceipts[0]!.markerId === mine.id &&
            approvalReceipts[0]!.type === "approval",
          `recordApproval must emit one receipt for (plan.md, ${mine.id}), got ${JSON.stringify(approvalReceipts)}`
        );

        // The marker route: one receipt, for the marker it minted.
        const commented = unwrap(
          await store.addMarker(
            "plan.md",
            {
              baseVersionId: approved.versionId,
              type: "comment",
              anchor: { quote: "alpha", spliceByteOffset: 5 },
              payload: { text: "note" },
            },
            principal
          ),
          "addMarker"
        );
        const commentReceipts = receiptsOf(last());
        assert(
          commentReceipts.length === 1 &&
            commentReceipts[0]!.path === "plan.md" &&
            commentReceipts[0]!.markerId === commented.marker.id &&
            commentReceipts[0]!.type === "comment",
          `addMarker must emit one receipt for its own marker, got ${JSON.stringify(commentReceipts)}`
        );

        // THE case: a plain save whose bytes already contain a well-formed
        // approval marker — the approval the route just wrote, re-submitted
        // through the save door with a prose edit. `saveLocked` is shared by
        // both doors; only the mint call sites may hand it a receipt.
        const current = unwrapText(await store.read("plan.md"), "read");
        assert(current.content.includes('"type":"approval"'), "the bytes must carry the approval");
        const resaved = unwrap(
          await store.save(
            "plan.md",
            { content: `${current.content}\nmore prose\n`, baseVersionId: commented.versionId },
            principal
          ),
          "save with approval bytes"
        );
        assert(resaved.versionId !== commented.versionId, "the save must have committed");
        const saveReceipts = receiptsOf(last());
        assert(
          saveReceipts.length === 0,
          `a plain save must emit NO receipt, got ${JSON.stringify(saveReceipts)}`
        );
        // And the same for a save that INTRODUCES those approval bytes on a
        // fresh document — the forgery shape itself, byte for byte.
        unwrap(
          await store.save("other.md", { content: current.content, baseVersionId: "" }, principal),
          "create carrying approval bytes"
        );
        assert(
          receiptsOf(last()).length === 0,
          "a create that carries a hand-written approval must emit NO receipt"
        );
      },
    },
    {
      // Issue #206. A doc read reports the WORKSPACE-GLOBAL head, so a
      // reviewer who reads doc A after someone saved doc B holds a base that
      // names B's commit — a commit absent from A's own history, which is what
      // the badge numbers against. The record must pin A's own latest version
      // instead, and the two must resolve the same bytes.
      name: "recordApproval pins the document's OWN latest version, not the workspace-global base",
      slice: "write",
      run: async (make) => {
        const { store, principal } = await make();
        const a1 = unwrap(
          await store.save("a.md", { content: "doc A\n", baseVersionId: "" }, principal),
          "create a.md"
        );
        // Advances the workspace head PAST a.md's last own version.
        const b1 = unwrap(
          await store.save("b.md", { content: "doc B\n", baseVersionId: "" }, principal),
          "create b.md"
        );
        assert(b1.versionId !== a1.versionId, "saving b.md must produce a new version");

        // What a reviewer reading a.md right now would send as their base.
        const readA = unwrapText(await store.read("a.md"), "read a.md");
        assert(
          readA.versionId === b1.versionId,
          `a doc read reports the workspace head; expected ${b1.versionId}, got ${readA.versionId}`
        );

        // a.md's own history BEFORE the decision — its newest entry is the
        // version the record must name. (After the decision the approval's own
        // commit is a.md's newest entry, so this has to be captured here.)
        const beforeHistory = unwrap(
          await store.history("a.md", { pageSize: 50, cursor: null }),
          "a.md history before approval"
        );
        const ownLatest = beforeHistory.items[0];
        assert(ownLatest !== undefined, "a.md must have at least one version of its own");
        assert(
          ownLatest.versionId !== readA.versionId,
          "fixture is not exercising the bug: a.md's own latest must differ from the read's head"
        );

        const approved = unwrap(
          await store.recordApproval(
            "a.md",
            { decision: "approved", baseVersionId: readA.versionId },
            principal
          ),
          "recordApproval"
        );
        const record = approved.approvals.find((m) => m.principalId === principal.principalId);
        assert(record !== undefined, "the approval record must exist");
        const pinned = (record.payload as { versionId?: string }).versionId;
        assert(
          pinned === ownLatest.versionId,
          `approval must pin a.md's own latest version ${ownLatest.versionId}, got ${String(pinned)}`
        );

        // The semantic that makes the re-pin safe: nothing between a.md's own
        // latest version and the global base touched a.md, so "view the
        // approved version" resolves the same bytes either way.
        const atPin = unwrap(await store.readVersion("a.md", ownLatest.versionId), "read at pin");
        const atBase = unwrap(await store.readVersion("a.md", readA.versionId), "read at base");
        assert(
          atPin.encoding === "text" && atBase.encoding === "text",
          "a.md must read back as text at both versions"
        );
        assert(
          atPin.encoding === "text" &&
            atBase.encoding === "text" &&
            atPin.content === atBase.content,
          "the approved version and the global base must resolve identical content"
        );
      },
    },
    {
      // Issue #206, the request half — same rule, the other write door.
      name: "addMarker approval_request pins the document's OWN latest version, not the workspace-global base",
      slice: "write",
      run: async (make) => {
        const { store, principal } = await make();
        const reviewer: DocPrincipal = {
          principalId: "reviewer-principal-id",
          displayName: "Reviewer",
          email: "reviewer@example.com",
          principalKind: "user",
        };
        unwrap(await store.save("a.md", { content: "doc A\n", baseVersionId: "" }, principal), "create a.md");
        const b1 = unwrap(
          await store.save("b.md", { content: "doc B\n", baseVersionId: "" }, principal),
          "create b.md"
        );

        const readA = unwrapText(await store.read("a.md"), "read a.md");
        assert(readA.versionId === b1.versionId, "a doc read reports the workspace head");

        const beforeHistory = unwrap(
          await store.history("a.md", { pageSize: 50, cursor: null }),
          "a.md history before request"
        );
        const ownLatest = beforeHistory.items[0];
        assert(ownLatest !== undefined, "a.md must have at least one version of its own");
        assert(
          ownLatest.versionId !== readA.versionId,
          "fixture is not exercising the bug: a.md's own latest must differ from the read's head"
        );

        const added = unwrap(
          await store.addMarker(
            "a.md",
            {
              baseVersionId: readA.versionId,
              type: "approval_request",
              anchor: { quote: "", spliceByteOffset: 0 },
              payload: {},
              assignedTo: { principalId: reviewer.principalId, name: reviewer.displayName },
            },
            principal
          ),
          "addMarker approval_request"
        );
        const pinned = (added.marker.payload as ApprovalRequestPayload).versionId;
        assert(
          pinned === ownLatest.versionId,
          `a request must pin a.md's own latest version ${ownLatest.versionId}, got ${String(pinned)}`
        );
      },
    },
    {
      // The seeded doc deliberately has NO final newline: that is the case
      // where the marker is glued to the last line, and where an append rule
      // that padded with a leading newline would move the very hash the
      // request just pinned.
      name: "addMarker approval_request stamps a server contentHash and does not move the doc's contentHash",
      slice: "write",
      run: async (make) => {
        const { store, principal } = await make();
        const reviewer: DocPrincipal = {
          principalId: "reviewer-principal-id",
          displayName: "Reviewer",
          email: "reviewer@example.com",
          principalKind: "user",
        };
        const v1 = unwrap(
          await store.save("plan.md", { content: "alpha beta", baseVersionId: "" }, principal),
          "create save"
        );
        const before = unwrapText(await store.read("plan.md"), "read before request");
        const added = unwrap(
          await store.addMarker(
            "plan.md",
            {
              baseVersionId: v1.versionId,
              type: "approval_request",
              // Ignored by construction — a request is about the document.
              anchor: { quote: "alpha", spliceByteOffset: 5 },
              // A client-sent pin must be discarded, never trusted.
              payload: { contentHash: "sha256:client-supplied", note: "please sign off" },
              assignedTo: { principalId: reviewer.principalId, name: reviewer.displayName },
            },
            principal
          ),
          "addMarker approval_request"
        );
        const payload = added.marker.payload as ApprovalRequestPayload;
        assert(
          payload.contentHash === before.contentHash,
          `request must pin the SERVER's contentHash, got ${String(payload.contentHash)}`
        );
        assert(added.marker.anchor === undefined, "a request must not persist an anchor");
        const after = unwrapText(await store.read("plan.md"), "read after request");
        assert(
          after.contentHash === before.contentHash,
          "recording a request is a marker-only op and must not move the doc's contentHash"
        );
        assert(after.markers.length === 1, `expected 1 marker, got ${after.markers.length}`);
        assert(after.markers[0]!.status === "open", "a fresh request must be open");
      },
    },
    {
      name: "recordApproval resolves an open approval_request assigned to the caller and leaves another principal's untouched",
      slice: "write",
      run: async (make) => {
        const { store, principal } = await make();
        const other: DocPrincipal = {
          principalId: "other-principal-id",
          displayName: "Other User",
          email: "other@example.com",
          principalKind: "user",
        };
        const v1 = unwrap(
          await store.save("plan.md", { content: "alpha beta\n", baseVersionId: "" }, principal),
          "create save"
        );
        const forCaller = unwrap(
          await store.addMarker(
            "plan.md",
            {
              baseVersionId: v1.versionId,
              type: "approval_request",
              anchor: { quote: "", spliceByteOffset: 0 },
              payload: {},
              assignedTo: { principalId: principal.principalId, name: principal.displayName },
            },
            other
          ),
          "addMarker request for the caller"
        );
        const forOther = unwrap(
          await store.addMarker(
            "plan.md",
            {
              baseVersionId: forCaller.versionId,
              type: "approval_request",
              anchor: { quote: "", spliceByteOffset: 0 },
              payload: {},
              assignedTo: { principalId: other.principalId, name: other.displayName },
            },
            principal
          ),
          "addMarker request for the other principal"
        );
        const approved = unwrap(
          await store.recordApproval(
            "plan.md",
            { decision: "approved", baseVersionId: forOther.versionId },
            principal
          ),
          "recordApproval"
        );
        assert(
          JSON.stringify(approved.resolvedRequestIds) === JSON.stringify([forCaller.marker.id]),
          `only the caller's request may be reported resolved: ${JSON.stringify(approved.resolvedRequestIds)}`
        );
        const read = unwrapText(await store.read("plan.md"), "read after approval");
        const mine = read.markers.find((m) => m.id === forCaller.marker.id);
        const theirs = read.markers.find((m) => m.id === forOther.marker.id);
        assert(mine !== undefined && theirs !== undefined, "both requests must survive the decision");
        assert(mine.status === "resolved", "the caller's request must be resolved by their decision");
        assert(theirs.status === "open", "another principal's request must be left open");
      },
    },
    {
      // REGRESSION. The generic patch path removes a marker's span and
      // re-splices it with fresh newline padding — which, for a request
      // appended at EOF, adds a prose byte on every call and stales the very
      // hash the request pinned. The seeded doc ends WITH a newline on
      // purpose: that is the shape where the marker lands in a "\n…\n"
      // sandwich and the padding rule fires once per patch, forever. Answering
      // or cancelling an ask must be a marker-only op in BOTH stores.
      name: "patching a sign-off request's status does not move the doc's contentHash",
      slice: "write",
      run: async (make) => {
        const { store, principal } = await make();
        const v1 = unwrap(
          await store.save("plan.md", { content: "alpha beta\n", baseVersionId: "" }, principal),
          "create save"
        );
        const added = unwrap(
          await store.addMarker(
            "plan.md",
            {
              baseVersionId: v1.versionId,
              type: "approval_request",
              anchor: { quote: "", spliceByteOffset: 0 },
              payload: { note: "please sign off" },
              assignedTo: { principalId: principal.principalId, name: principal.displayName },
            },
            principal
          ),
          "addMarker approval_request"
        );
        const before = unwrapText(await store.read("plan.md"), "read before patch");
        const pinned = (added.marker.payload as ApprovalRequestPayload).contentHash;
        assert(
          pinned === before.contentHash,
          "precondition: a fresh request must pin the document's current hash"
        );

        const patched = unwrap(
          await store.patchMarker(
            "plan.md",
            added.marker.id,
            { baseVersionId: added.versionId, status: "resolved" },
            principal
          ),
          "patchMarker status"
        );
        assert(patched.marker.status === "resolved", "the patch must actually flip the status");

        const after = unwrapText(await store.read("plan.md"), "read after patch");
        assert(
          after.contentHash === before.contentHash,
          `patching a request is a marker-only op and must not move contentHash (${before.contentHash} -> ${after.contentHash})`
        );
        // Stated separately from the line above: the point of the invariant is
        // that the pin stays LIVE, not merely that two reads agree.
        assert(
          after.contentHash === pinned,
          "the request's own pin must still be current after its status flips"
        );
        const request = after.markers.find((m) => m.id === added.marker.id);
        assert(request !== undefined, "the request must survive its own patch");
        assert(request.status === "resolved", "the persisted request must read back resolved");
        assert(
          (request.payload as ApprovalRequestPayload).note === "please sign off",
          "the server-stamped payload must survive the status flip"
        );
      },
    },
    {
      name: 'queryMarkers resolves assignedTo="me" to the calling principal',
      slice: "write",
      run: async (make) => {
        const { store, principal } = await make();
        const other: DocPrincipal = {
          principalId: "other-principal-id",
          displayName: "Other User",
          email: "other@example.com",
          principalKind: "user",
        };
        const v1 = unwrap(
          await store.save("plan.md", { content: "alpha beta gamma\n", baseVersionId: "" }, principal),
          "create save"
        );
        const assigned = unwrap(
          await store.addMarker(
            "plan.md",
            {
              baseVersionId: v1.versionId,
              type: "comment",
              anchor: { quote: "alpha", spliceByteOffset: 5 },
              payload: { text: "for me" },
              assignedTo: { principalId: principal.principalId, name: principal.displayName },
            },
            principal
          ),
          "addMarker assigned to principal A"
        );
        unwrap(
          await store.addMarker(
            "plan.md",
            {
              baseVersionId: assigned.versionId,
              type: "comment",
              anchor: { quote: "beta", spliceByteOffset: 10 },
              payload: { text: "for them" },
              assignedTo: { principalId: other.principalId, name: other.displayName },
            },
            principal
          ),
          "addMarker assigned to principal B"
        );
        const mine = unwrap(
          await store.queryMarkers({ assignedTo: "me" }, principal),
          "queryMarkers me as principal A"
        );
        assert(mine.items.length === 1, `assignedTo=me for A must match exactly its marker, got ${mine.items.length}`);
        assert(mine.items[0]!.marker.id === assigned.marker.id, "assignedTo=me must resolve to the CALLING principal's marker");
        const theirs = unwrap(
          await store.queryMarkers({ assignedTo: "me" }, other),
          "queryMarkers me as principal B"
        );
        assert(theirs.items.length === 1, `assignedTo=me for B must match exactly its marker, got ${theirs.items.length}`);
        assert(theirs.items[0]!.marker.id !== assigned.marker.id, "assignedTo=me must not leak another principal's assignment");
      },
    },
    {
      // Same hole class as the write-slice case above, on the OTHER write
      // seam: a rename's destination must be gated identically to a save's
      // path, or `plan.md` -> `notes.txt` / `.git/hooks/x.md` slips through
      // on a store that only confines the path instead of classifying it.
      name: "rename to a path the store will not list is bad_request; an unsafe source or destination is not_found",
      slice: "write",
      run: async (make) => {
        const ctx = await make();
        const { store, principal } = ctx;
        const unlistable = ctx.unlistablePath ?? DEFAULT_UNLISTABLE_PATH;
        const v1 = unwrap(
          await store.save("plan.md", { content: "hello\n", baseVersionId: "" }, principal),
          "create save"
        );

        expectError(
          await store.rename({ from: "plan.md", to: unlistable, baseVersionId: v1.versionId }),
          "bad_request",
          `rename to unlistable path ${unlistable}`
        );
        const page = unwrap(await store.list({ pageSize: 50, cursor: null }), "list after refused rename");
        assert(
          !page.docs.some((d) => d.path === unlistable),
          `a refused rename must leave nothing to list: ${JSON.stringify(page.docs.map((d) => d.path))}`
        );
        assert(page.docs.some((d) => d.path === "plan.md"), "a refused rename must leave the source in place");

        // Unsafe paths are refused as not_found on EITHER side — an escape
        // attempt learns nothing about what the store holds. `.git` segments
        // are included because path confinement alone accepts them: they
        // resolve INSIDE the workspace root.
        for (const unsafe of ["../escape.md", ".git/config"]) {
          expectError(
            await store.rename({ from: "plan.md", to: unsafe, baseVersionId: v1.versionId }),
            "not_found",
            `rename to unsafe path ${unsafe}`
          );
          expectError(
            await store.rename({ from: unsafe, to: "moved.md", baseVersionId: v1.versionId }),
            "not_found",
            `rename from unsafe path ${unsafe}`
          );
        }
      },
    },
    {
      // Issue #707 (agent-memory D3): `remove` is OPTIONAL on the seam, so a
      // store that does not implement it passes this case vacuously. One that
      // does must delete as a NEW version — history is never rewritten — under
      // the same base rules as `save`.
      name: "remove (when implemented) deletes as a new version: read is not_found, history still lists the create",
      slice: "write",
      run: async (make) => {
        const { store, principal } = await make();
        if (store.remove === undefined) return;
        const v1 = unwrap(
          await store.save("gone.md", { content: "soon gone\n", baseVersionId: "" }, principal),
          "create save"
        );
        expectError(await store.remove("missing.md", v1.versionId), "not_found", "remove of an absent doc");
        expectStale(
          await store.remove("gone.md", "no-such-version"),
          { staleReason: "base_unknown", currentVersionId: v1.versionId },
          "remove with an unknown base",
          false
        );
        const removed = unwrap(await store.remove("gone.md", v1.versionId), "remove");
        assert(removed.versionId.length > 0, "remove must return a non-empty versionId");
        assert(removed.versionId !== v1.versionId, "remove must append a NEW version");
        expectError(await store.read("gone.md"), "not_found", "read after remove");
        const history = unwrap(await store.history("gone.md", { pageSize: 10, cursor: null }), "history after remove");
        assert(
          history.items.some((item) => item.versionId === v1.versionId),
          `history must still list the create after a remove: ${JSON.stringify(history.items.map((i) => i.versionId))}`
        );
        const old = unwrap(await store.readVersion("gone.md", v1.versionId), "readVersion of the removed doc's create");
        assert(old.encoding === "text" && old.content === "soon gone\n", "the removed doc's prior bytes stay readable");
      },
    },
    // -----------------------------------------------------------------------
    // Issue #1648 (specs/document-delete-design.md): delete and restore. Every
    // case passes vacuously for a store without `remove`, `restoreDeleted`
    // and `listDeleted` (the seam's optional members), like the case above.
    // -----------------------------------------------------------------------
    {
      // I1 + I10: no content is ever lost, and a sign-off survives the trip.
      name: "delete then restore (when implemented) is byte-identical — every marker type, a binary document, an image — and every earlier version stays readable",
      slice: "write",
      run: async (make) => {
        const { store, principal } = await make();
        const ops = deleteSurface(store);
        if (ops === null) return;

        // A markdown document carrying every marker type, each written by the
        // store's own door, then approved (I10).
        let tip = unwrap(
          await store.save("plan.md", { content: "# Plan\n\nalpha beta gamma delta\n", baseVersionId: "" }, principal),
          "create"
        ).versionId;
        const text = async (): Promise<string> => unwrapText(await store.read("plan.md"), "read").content;
        const add = async (input: Omit<Parameters<DocStore["addMarker"]>[1], "baseVersionId">, what: string) => {
          const added = unwrap(await store.addMarker("plan.md", { ...input, baseVersionId: tip }, principal), what);
          tip = added.versionId;
          return added.marker;
        };
        await add({ type: "comment", anchor: { quote: "alpha", spliceByteOffset: endOf(await text(), "alpha") }, payload: { text: "keep this" } }, "comment");
        const question = await add(
          { type: "question", anchor: { quote: "beta", spliceByteOffset: endOf(await text(), "beta") }, payload: { prompt: "why so?" } },
          "question"
        );
        await add(
          { type: "answer", anchor: { quote: "beta", spliceByteOffset: endOf(await text(), "beta") }, payload: { questionId: question.id, free: "because" } },
          "answer"
        );
        await add(
          { type: "suggestion", anchor: { quote: "gamma", spliceByteOffset: endOf(await text(), "gamma") }, payload: { op: "replace", replacement: "GAMMA" } },
          "suggestion"
        );
        await add(
          {
            type: "approval_request",
            anchor: { quote: "", spliceByteOffset: 0 },
            payload: { note: "please sign off" },
            // Another person's ask: this principal's approval below does not
            // close it, so it is still pending through the round trip.
            assignedTo: { principalId: "other-principal-id", name: "Other User" },
          },
          "approval_request"
        );
        tip = unwrap(await store.recordApproval("plan.md", { decision: "approved", baseVersionId: tip }, principal), "approve").versionId;

        const before = unwrapText(await store.read("plan.md"), "read before delete");
        const types = new Set(before.markers.map((m) => m.type));
        for (const type of ["comment", "question", "answer", "suggestion", "approval", "approval_request"]) {
          assert(types.has(type as never), `precondition: the document carries a ${type} marker`);
        }
        const approvalOf = (markers: TextReadResult["markers"]) =>
          markers.find((m) => m.type === "approval" && (m.payload as ApprovalPayload).decision === "approved");
        assert(
          (approvalOf(before.markers)?.payload as ApprovalPayload | undefined)?.contentHash === before.contentHash,
          "precondition: the approval is current"
        );
        const priorIds = unwrap(await store.history("plan.md", { pageSize: 50, cursor: null }), "history").items.map(
          (i) => i.versionId
        );
        const priorBytes = new Map<string, string>();
        for (const id of priorIds) {
          const v = unwrap(await store.readVersion("plan.md", id), `readVersion ${id}`);
          assert(v.encoding === "text", "text versions");
          priorBytes.set(id, v.content);
        }

        const removed = unwrap(await ops.remove("plan.md", before.versionId), "remove");
        expectError(await store.read("plan.md"), "not_found", "read after delete");
        for (const [id, content] of priorBytes) {
          const v = unwrap(await store.readVersion("plan.md", id), `readVersion ${id} after delete`);
          assert(v.encoding === "text" && v.content === content, `version ${id} must read byte-identical after the delete`);
        }

        const restored = unwrap(await ops.restore("plan.md"), "restore");
        assert(restored.path === "plan.md", "restore names its path");
        assert(restored.restoredFrom === tip, `restore brings back the last version before the delete (${restored.restoredFrom} vs ${tip})`);
        assert(restored.versionId !== removed.versionId && restored.versionId !== tip, "restore is a NEW version");
        const after = unwrapText(await store.read("plan.md"), "read after restore");
        assert(after.content === before.content, "restored bytes must equal the deleted file's bytes, every marker included");
        assert(after.contentHash === before.contentHash, "the restored contentHash is the deleted file's");
        assert(after.versionId === restored.versionId, "a read after the restore is at the restore's version");
        assert(JSON.stringify(after.markers) === JSON.stringify(before.markers), "the parsed markers are unchanged");
        assert(
          (approvalOf(after.markers)?.payload as ApprovalPayload | undefined)?.contentHash === after.contentHash,
          "a sign-off current before the delete is current after the restore (I10)"
        );
        const requests = unwrap(await store.queryMarkers({ type: "approval_request", status: "open" }, principal), "queryMarkers");
        assert(
          requests.items.some((item) => item.docPath === "plan.md"),
          "an open sign-off request is in the marker query again after the restore"
        );
        for (const [id, content] of priorBytes) {
          const v = unwrap(await store.readVersion("plan.md", id), `readVersion ${id} after restore`);
          assert(v.encoding === "text" && v.content === content, `version ${id} must read byte-identical after the restore`);
        }

        // A binary document: both versions, and the restore, byte-identical.
        const bytesA = Buffer.from(ZIP_BYTES);
        const bytesB = Buffer.concat([bytesA, Buffer.from([0x00, 0xfe, 0x01])]);
        const d1 = unwrap(
          await store.save("report.docx", { contentBase64: bytesA.toString("base64"), baseVersionId: "" }, principal),
          "docx create"
        ).versionId;
        const d2 = unwrap(
          await store.save("report.docx", { contentBase64: bytesB.toString("base64"), baseVersionId: d1 }, principal),
          "docx edit"
        ).versionId;
        unwrap(await ops.remove("report.docx", d2), "docx remove");
        expectError(await store.read("report.docx"), "not_found", "docx read after delete");
        for (const [id, bytes] of [[d1, bytesA], [d2, bytesB]] as const) {
          const v = unwrap(await store.readVersion("report.docx", id), `docx readVersion ${id}`);
          assert(v.encoding === "binary" && Buffer.from(v.bytes).equals(bytes), "docx versions stay byte-identical");
        }
        const docxBack = unwrap(await ops.restore("report.docx"), "docx restore");
        assert(docxBack.restoredFrom === d2, "the docx restore names its last version");
        const docx = unwrapBinary(await store.read("report.docx"), "docx read after restore");
        assert(Buffer.from(docx.bytes).equals(bytesB), "the docx restore is byte-identical");
        assert(docx.contentHash === binaryContentHash(bytesB), "the docx hash is the deleted bytes' hash");

        // An image: removed and restored the same way (its base is the asset read's version).
        if (store.readAssetBytes !== undefined) {
          const imageCreate = unwrap(
            await store.save("img/shot.png", { contentBase64: Buffer.from(IMAGE_PNG).toString("base64"), baseVersionId: "" }, principal),
            "image create"
          );
          // The base is the version the asset read returned; a store that
          // names none falls back to any version it holds (the per-path rule).
          const asset = unwrap(await store.readAssetBytes("img/shot.png"), "readAssetBytes");
          unwrap(await ops.remove("img/shot.png", asset.versionId ?? imageCreate.versionId), "image remove");
          expectError(await store.readAssetBytes("img/shot.png"), "not_found", "image read after delete");
          const listed = unwrap(await ops.listDeleted(10, null), "listDeleted");
          const row = listed.items.find((item) => item.path === "img/shot.png");
          assert(row?.kind === "image" && row.bytes === IMAGE_PNG.byteLength, `the image is listed as an image: ${JSON.stringify(row)}`);
          unwrap(await ops.restore("img/shot.png"), "image restore");
          const back = unwrap(await store.readAssetBytes("img/shot.png"), "readAssetBytes after restore");
          assert(Buffer.from(back.bytes).equals(Buffer.from(IMAGE_PNG)), "the image restore is byte-identical");
        }
      },
    },
    {
      // I3 (a)–(e): the per-document compare-and-set decides every race.
      name: "delete and restore (when implemented) race edits through the per-document gate: one wins, the loser is refused with its reason, no edit is lost",
      slice: "write",
      run: async (make) => {
        const { store, principal, documentDeletedReason } = await make();
        const ops = deleteSurface(store);
        if (ops === null) return;
        // What a write against a deleted file answers: `document_deleted`
        // only where the store was built to say so, else today's reason.
        const deletedReason = documentDeletedReason === true ? "document_deleted" : "document_moved";

        // (a) An edit that lands first refuses the delete.
        const v1 = unwrap(await store.save("a.md", { content: "one\n", baseVersionId: "" }, principal), "create").versionId;
        const v2 = unwrap(await store.save("a.md", { content: "two\n", baseVersionId: v1 }, principal), "edit").versionId;
        expectStale(await ops.remove("a.md", v1), { staleReason: "document_moved", currentVersionId: v2 }, "(a) delete after an edit");
        assert(unwrapText(await store.read("a.md"), "read").content === "two\n", "(a) the edit stands");

        // (b) A delete that lands first refuses the edit, which creates nothing.
        const del = unwrap(await ops.remove("a.md", v2), "(b) delete").versionId;
        expectStale(
          await store.save("a.md", { content: "three\n", baseVersionId: v2 }, principal),
          { staleReason: deletedReason, currentVersionId: del },
          "(b) edit after a delete"
        );
        expectError(await store.read("a.md"), "not_found", "(b) the refused edit re-created nothing");
        const marker = await store.addMarker(
          "a.md",
          { baseVersionId: v2, type: "comment", anchor: { quote: "two", spliceByteOffset: 3 }, payload: { text: "late" } },
          principal
        );
        expectError(marker, "not_found", "(b) a marker write on a deleted file");
        const listed = unwrap(await ops.listDeleted(10, null), "listDeleted").items.filter((i) => i.path === "a.md");
        assert(listed.length === 1 && listed[0]!.deleteVersionId === del, "(b) the file is deleted exactly once");

        // (c) The second of two deletes finds nothing to delete.
        expectError(await ops.remove("a.md", v2), "not_found", "(c) a second delete");

        // (d) The second of two restores finds the path live.
        unwrap(await ops.restore("a.md"), "(d) restore");
        expectError(await ops.restore("a.md"), "already_exists", "(d) a second restore");
        assert(unwrapText(await store.read("a.md"), "read").content === "two\n", "(d) the restore holds the last bytes");

        // (e) A delete of one document never refuses an edit of another, in
        // either order, from the same stale base.
        unwrap(await store.save("b.md", { content: "b\n", baseVersionId: "" }, principal), "create b");
        unwrap(await store.save("c.md", { content: "c\n", baseVersionId: "" }, principal), "create c");
        unwrap(await store.save("d.md", { content: "d\n", baseVersionId: "" }, principal), "create d");
        const base = unwrap(await store.save("e.md", { content: "e\n", baseVersionId: "" }, principal), "create e").versionId;
        unwrap(await ops.remove("b.md", base), "(e) delete b");
        unwrap(await store.save("c.md", { content: "c2\n", baseVersionId: base }, principal), "(e) edit c after deleting b");
        unwrap(await store.save("d.md", { content: "d2\n", baseVersionId: base }, principal), "(e) edit d");
        unwrap(await ops.remove("e.md", base), "(e) delete e after editing d");

        // Concurrently, the same three races: exactly one wins every time.
        for (let round = 0; round < 3; round++) {
          const path = `race-${round}.md`;
          const base0 = unwrap(await store.save(path, { content: "base\n", baseVersionId: "" }, principal), "create").versionId;
          const [removedR, editedR] = await Promise.all([
            ops.remove(path, base0),
            store.save(path, { content: "edited\n", baseVersionId: base0 }, principal),
          ]);
          assert(removedR.ok !== editedR.ok, `round ${round}: exactly one of a racing delete and edit lands`);
          if (editedR.ok) {
            assert(!removedR.ok && removedR.error.code === "precondition_failed" && removedR.error.staleReason === "document_moved",
              `round ${round}: the losing delete is document_moved: ${JSON.stringify(removedR)}`);
            const v = unwrap(await store.readVersion(path, editedR.value.versionId), "the edit's version");
            assert(v.encoding === "text" && v.content === "edited\n", "the winning edit's bytes are in history");
          } else {
            assert(!editedR.ok && editedR.error.code === "precondition_failed" && editedR.error.staleReason === deletedReason,
              `round ${round}: the losing edit is ${deletedReason}: ${JSON.stringify(editedR)}`);
            expectError(await store.read(path), "not_found", "the losing edit re-created nothing");
            const back = unwrap(await ops.restore(path), "restore after the race");
            assert(back.restoredFrom === base0, "the deleted bytes are the base's");
          }

          const tipNow = unwrapText(await store.read(path), "read").versionId;
          const deletes = await Promise.all([ops.remove(path, tipNow), ops.remove(path, tipNow)]);
          assert(deletes.filter((r) => r.ok).length === 1, `round ${round}: exactly one of two racing deletes lands`);
          for (const r of deletes) {
            if (!r.ok) {
              assert(r.error.code === "not_found" || r.error.code === "precondition_failed", `the losing delete: ${JSON.stringify(r)}`);
            }
          }
          const restores = await Promise.all([ops.restore(path), ops.restore(path)]);
          assert(restores.filter((r) => r.ok).length === 1, `round ${round}: exactly one of two racing restores lands`);
          for (const r of restores) {
            if (!r.ok) assert(r.error.code === "already_exists", `the losing restore: ${JSON.stringify(r)}`);
          }
        }
      },
    },
    {
      // I4 (list, markers) and D11: what a deleted file leaves, what comes back,
      // and History across a delete and a later create at the same path.
      name: "a deleted file (when implemented) leaves the list and marker queries and returns with its markers; a create at its path is a new life History reads across",
      slice: "write",
      run: async (make) => {
        const { store, principal } = await make();
        const ops = deleteSurface(store);
        if (ops === null) return;
        const v1 = unwrap(await store.save("m.md", { content: "first life\n", baseVersionId: "" }, principal), "create").versionId;
        const commented = unwrap(
          await store.addMarker(
            "m.md",
            { baseVersionId: v1, type: "comment", anchor: { quote: "first life", spliceByteOffset: 10 }, payload: { text: "open" } },
            principal
          ),
          "comment"
        );
        const openComments = async () =>
          unwrap(await store.queryMarkers({ type: "comment", status: "open" }, principal), "queryMarkers").items.filter(
            (i) => i.docPath === "m.md"
          );
        const listed = async () => unwrap(await store.list({ pageSize: 50, cursor: null }), "list").docs.map((d) => d.path);
        assert((await openComments()).length === 1 && (await listed()).includes("m.md"), "precondition");

        const del = unwrap(await ops.remove("m.md", commented.versionId), "remove").versionId;
        assert(!(await listed()).includes("m.md"), "a deleted file is not listed");
        assert((await openComments()).length === 0, "a deleted file's markers leave the marker query");
        const deletedPage = unwrap(await store.history("m.md", { pageSize: 10, cursor: null }), "history of the deleted file");
        assert(deletedPage.items[0]?.versionId === del && deletedPage.items[0]?.kind === "deleted", "the delete is History's newest row, kind deleted");
        assert(
          deletedPage.deleted !== undefined &&
            deletedPage.deleted.versionId === del &&
            deletedPage.deleted.lastVersionId === commented.versionId &&
            deletedPage.deleted.by.name.length > 0 &&
            Number.isFinite(Date.parse(deletedPage.deleted.at)),
          `the first page of a deleted file names its delete: ${JSON.stringify(deletedPage.deleted)}`
        );

        const back = unwrap(await ops.restore("m.md"), "restore");
        assert((await listed()).includes("m.md"), "a restored file is listed again");
        const again = await openComments();
        assert(again.length === 1 && again[0]!.marker.id === commented.marker.id, "its open comment is back, unchanged");
        const livePage = unwrap(await store.history("m.md", { pageSize: 10, cursor: null }), "history after restore");
        assert(livePage.deleted === undefined, "a live file's History names no delete");
        assert(
          JSON.stringify(livePage.items.slice(0, 3).map((i) => i.versionId)) === JSON.stringify([back.versionId, del, commented.versionId]),
          "History reads restore, delete, the last edit"
        );
        assert(livePage.items[0]!.kind === undefined, "the restore row is not a delete");

        // A delete, then a CREATE at the path: a new life. Nothing to restore
        // while it lives, and History reads across both lives.
        const del2 = unwrap(await ops.remove("m.md", back.versionId), "second delete").versionId;
        const created = unwrap(await store.save("m.md", { content: "second life\n", baseVersionId: "" }, principal), "create again").versionId;
        assert(unwrapText(await store.read("m.md"), "read").content === "second life\n", "the new life reads");
        assert(!unwrap(await ops.listDeleted(50, null), "listDeleted").items.some((i) => i.path === "m.md"), "a re-created path is not deleted");
        expectError(await ops.restore("m.md"), "already_exists", "restore while the path lives");
        const across = unwrap(await store.history("m.md", { pageSize: 10, cursor: null }), "history across lives").items.map((i) => i.versionId);
        assert(
          JSON.stringify(across.slice(0, 5)) === JSON.stringify([created, del2, back.versionId, del, commented.versionId]),
          `History reads across the delete: ${JSON.stringify(across)}`
        );
        const old = unwrap(await store.readVersion("m.md", commented.versionId), "the first life's last version");
        assert(old.encoding === "text" && old.content.startsWith("first life"), "the first life's bytes stay readable");
      },
    },
    {
      // §4.3: the deleted list.
      name: "the deleted list (when implemented) names each deleted file once, newest first, paged, with who, when and size — never a rename or a re-created path",
      slice: "write",
      run: async (make) => {
        const { store, principal } = await make();
        const ops = deleteSurface(store);
        if (ops === null) return;
        assert(unwrap(await ops.listDeleted(10, null), "empty list").items.length === 0, "nothing deleted yet");
        const x = unwrap(await store.save("x.md", { content: "x\n", baseVersionId: "" }, principal), "x").versionId;
        const y = unwrap(await store.save("y.md", { content: "yy\n", baseVersionId: "" }, principal), "y").versionId;
        const z = unwrap(await store.save("z.md", { content: "zzz\n", baseVersionId: "" }, principal), "z").versionId;
        const dx = unwrap(await ops.remove("x.md", x), "delete x").versionId;
        const dy = unwrap(await ops.remove("y.md", y), "delete y").versionId;
        const tip = unwrapText(await store.read("z.md"), "read z").versionId;
        assert(tip !== z, "precondition: the tip moved past z's create");
        unwrap(await store.rename({ from: "z.md", to: "w.md", baseVersionId: tip }), "rename z");

        const page = unwrap(await ops.listDeleted(10, null), "listDeleted");
        assert(page.nextCursor === null, "one page holds all");
        assert(
          JSON.stringify(page.items.map((i) => i.path)) === JSON.stringify(["y.md", "x.md"]),
          `newest delete first, no rename: ${JSON.stringify(page.items.map((i) => i.path))}`
        );
        const [rowY, rowX] = page.items;
        assert(
          rowY!.kind === "document" && rowY!.bytes === 3 && rowY!.deleteVersionId === dy && rowY!.lastVersionId === y,
          `y's row: ${JSON.stringify(rowY)}`
        );
        assert(rowX!.deleteVersionId === dx && rowX!.lastVersionId === x && rowX!.bytes === 2, `x's row: ${JSON.stringify(rowX)}`);
        for (const row of page.items) {
          assert(row.deletedBy.name.length > 0 && Number.isFinite(Date.parse(row.deletedAt)), "who and when");
        }

        const paged: string[] = [];
        let cursor: string | null = null;
        for (let i = 0; i < 5; i++) {
          const one: DeletedFilesPage = unwrap(await ops.listDeleted(1, cursor), `page ${i}`);
          paged.push(...one.items.map((r) => r.path));
          cursor = one.nextCursor;
          if (cursor === null) break;
        }
        assert(cursor === null && JSON.stringify(paged) === JSON.stringify(["y.md", "x.md"]), `paged: ${JSON.stringify(paged)}`);
        expectError(await ops.listDeleted(10, "not-a-cursor"), "bad_request", "an unknown cursor");

        unwrap(await store.save("x.md", { content: "x again\n", baseVersionId: "" }, principal), "re-create x");
        const after = unwrap(await ops.listDeleted(10, null), "listDeleted after re-create").items.map((i) => i.path);
        assert(JSON.stringify(after) === JSON.stringify(["y.md"]), `a re-created path leaves the list: ${JSON.stringify(after)}`);
        expectError(await ops.restore("z.md"), "not_found", "a path that left by rename is not restorable");
        expectError(await ops.restore("never.md"), "not_found", "a path that never existed");
      },
    },
    {
      // §4.2: restore targets the path's NEWEST delete. A later life renamed
      // away does not hide it; a delete already restored is not offered again.
      name: "restore (when implemented) targets the newest delete: a later life renamed away does not hide it, a restored delete is not offered again",
      slice: "write",
      run: async (make) => {
        const { store, principal, documentDeletedReason } = await make();
        const ops = deleteSurface(store);
        if (ops === null) return;
        const listedPaths = async () => unwrap(await ops.listDeleted(50, null), "listDeleted").items.map((i) => i.path);
        const historyDeleted = async (path: string) =>
          unwrap(await store.history(path, { pageSize: 5, cursor: null }), `history ${path}`).deleted;
        // A save carrying a base of the path's last life, refused: which reason?
        const staleReasonOf = async (path: string, base: string): Promise<string | undefined> => {
          const r = await store.save(path, { content: "late edit\n", baseVersionId: base }, principal);
          assert(!r.ok && r.error.code === "precondition_failed", `a save against absent ${path} is refused 412: ${JSON.stringify(r)}`);
          return r.ok ? undefined : r.error.staleReason;
        };

        // delete → re-create → rename away: LIFE-1 comes back at a.md.
        const life1 = unwrap(await store.save("a.md", { content: "LIFE-1\n", baseVersionId: "" }, principal), "life 1").versionId;
        unwrap(await ops.remove("a.md", life1), "delete life 1");
        const life2 = unwrap(await store.save("a.md", { content: "LIFE-2\n", baseVersionId: "" }, principal), "life 2").versionId;
        unwrap(await store.rename({ from: "a.md", to: "moved.md", baseVersionId: life2 }), "rename life 2 away");
        assert(JSON.stringify(await listedPaths()) === JSON.stringify(["a.md"]), "the first life's delete is still listed");
        // …but a.md is absent by the RENAME: History names no delete, and a
        // save from the renamed life's base is `document_moved`, whatever the store's option.
        assert((await historyDeleted("a.md")) === undefined, "History names no delete when a later life was renamed away");
        assert((await staleReasonOf("a.md", life2)) === "document_moved", "a LIFE-2 base is refused document_moved");
        const back = unwrap(await ops.restore("a.md"), "restore life 1");
        assert(back.restoredFrom === life1, "the first life's last version is what comes back");
        assert(unwrapText(await store.read("a.md"), "read a.md").content === "LIFE-1\n", "LIFE-1 is back at a.md");
        assert(unwrapText(await store.read("moved.md"), "read moved.md").content === "LIFE-2\n", "the renamed life is untouched");
        // Renaming the restored life away does not offer the delete again.
        unwrap(await store.rename({ from: "a.md", to: "restored-moved.md", baseVersionId: back.versionId }), "rename restored life away");
        assert(!(await listedPaths()).includes("a.md"), "a restored delete is not listed again after its life is renamed away");
        expectError(await ops.restore("a.md"), "not_found", "a restored delete is not restored twice");

        // delete → re-create → delete again: LIFE-2 (the newest delete) comes back.
        const b1 = unwrap(await store.save("b.md", { content: "B1\n", baseVersionId: "" }, principal), "b life 1").versionId;
        unwrap(await ops.remove("b.md", b1), "delete b life 1");
        const b2 = unwrap(await store.save("b.md", { content: "B2\n", baseVersionId: "" }, principal), "b life 2").versionId;
        const delB2 = unwrap(await ops.remove("b.md", b2), "delete b life 2").versionId;
        // The path's last life ended by a delete: History names it, and a
        // save from that life's base says so where the store is built to.
        assert((await historyDeleted("b.md"))?.versionId === delB2, "History names the delete that ended the last life");
        assert(
          (await staleReasonOf("b.md", b2)) === (documentDeletedReason === true ? "document_deleted" : "document_moved"),
          "a save against the deleted last life"
        );
        assert(unwrap(await ops.restore("b.md"), "restore b").restoredFrom === b2, "the newest delete is the one restored");
        const old = unwrap(await store.readVersion("b.md", b1), "b life 1 by version");
        assert(old.encoding === "text" && old.content === "B1\n", "the earlier life stays readable by version");

        // delete → restore → rename away: nothing to offer.
        const c1 = unwrap(await store.save("c.md", { content: "C\n", baseVersionId: "" }, principal), "c").versionId;
        unwrap(await ops.remove("c.md", c1), "delete c");
        const cBack = unwrap(await ops.restore("c.md"), "restore c").versionId;
        unwrap(await store.rename({ from: "c.md", to: "c2.md", baseVersionId: cBack }), "rename c away");
        // A rename away with no delete ever: nothing to offer either.
        const tip = unwrapText(await store.read("c2.md"), "read c2").versionId;
        unwrap(await store.rename({ from: "c2.md", to: "c3.md", baseVersionId: tip }), "rename c2 away");
        const listed = await listedPaths();
        assert(listed.length === 0, `nothing is left to restore: ${JSON.stringify(listed)}`);
        expectError(await ops.restore("c.md"), "not_found", "a delete already restored");
        expectError(await ops.restore("c2.md"), "not_found", "a path that only left by rename");
      },
    },
    // -----------------------------------------------------------------------
    // Binary slice (issue #139): the byte-identity invariant, pinned by BOTH
    // stores. Seeded through the store's own save path (contentBase64) —
    // both implementations are full stores, and going through the public
    // door is itself part of the contract under test.
    // -----------------------------------------------------------------------
    {
      // Issue #1648 (spec D10, D11, I6): only the deleted-file set reads a
      // deleted file or sees across a delete. Everyone else gets the answer a
      // path that never existed gets, and History begins at the current life.
      name: "a reader outside the deleted-file set (when implemented) gets not_found for a deleted file and never sees across a delete (I6)",
      slice: "write",
      run: async (make) => {
        const { store, principal, walledReader: walled } = await make();
        const ops = deleteSurface(store);
        if (ops === null || walled === undefined) return;
        const a1 = unwrap(await store.save("plan.md", { content: "life A one\n", baseVersionId: "" }, principal), "create A").versionId;
        const a2 = unwrap(await store.save("plan.md", { content: "life A two\n", baseVersionId: a1 }, principal), "edit A").versionId;
        const c1 = unwrap(await store.save("control.md", { content: "never deleted\n", baseVersionId: "" }, principal), "control").versionId;
        const delA = unwrap(await ops.remove("plan.md", a2), "delete A").versionId;

        // The walled reader: the deleted file is byte-identical to a path that
        // never existed, on every read.
        const same = (x: DocResult<unknown>, y: DocResult<unknown>, what: string) =>
          assert(JSON.stringify(x) === JSON.stringify(y), `${what}: ${JSON.stringify(x)} vs ${JSON.stringify(y)}`);
        expectError(await walled.history("plan.md", { pageSize: 10, cursor: null }), "not_found", "walled history of a deleted file");
        same(
          await walled.history("plan.md", { pageSize: 10, cursor: null }),
          await walled.history("never.md", { pageSize: 10, cursor: null }),
          "deleted vs never-existed history"
        );
        same(await walled.history("plan.md", { pageSize: 10, cursor: a1 }), await walled.history("never.md", { pageSize: 10, cursor: a1 }), "with a cursor");
        expectError(await walled.readVersion("plan.md", a2), "not_found", "walled readVersion of a deleted file");
        same(await walled.readVersion("plan.md", a2), await walled.readVersion("never.md", a2), "deleted vs never-existed readVersion");
        if (walled.versionIds !== undefined) {
          expectError(await walled.versionIds("plan.md"), "not_found", "walled versionIds of a deleted file");
          same(await walled.versionIds("plan.md"), await walled.versionIds("never.md"), "deleted vs never-existed versionIds");
        }
        // A path with no delete in its past is untouched.
        assert(
          unwrap(await walled.history("control.md", { pageSize: 10, cursor: null }), "control history").items[0]?.versionId === c1,
          "a never-deleted file's History is unchanged"
        );
        // The full reader still reads all of it.
        const fullDeleted = unwrap(await store.history("plan.md", { pageSize: 10, cursor: null }), "full history of the deleted file");
        assert(fullDeleted.deleted?.versionId === delA, "the full reader sees the deleted block");
        assert(unwrap(await store.readVersion("plan.md", a2), "full readVersion").encoding === "text", "the full reader reads A");

        // create A → delete → create B: the walled reader sees only B.
        const b1 = unwrap(await store.save("plan.md", { content: "life B one\n", baseVersionId: "" }, principal), "create B").versionId;
        const walledB = unwrap(await walled.history("plan.md", { pageSize: 10, cursor: null }), "walled history of B");
        assert(
          JSON.stringify(walledB.items.map((i) => i.versionId)) === JSON.stringify([b1]) && walledB.nextCursor === null && !walledB.hasMore,
          `the walled reader's History is B's life only: ${JSON.stringify(walledB.items.map((i) => i.versionId))}`
        );
        assert(walledB.deleted === undefined, "no deleted block for a walled reader");
        assert(
          unwrap(await walled.history("plan.md", { pageSize: 10, cursor: b1 }), "walled page past B").items.length === 0,
          "no page past the wall"
        );
        expectError(await walled.readVersion("plan.md", a1), "not_found", "walled readVersion of an A version");
        expectError(await walled.readVersion("plan.md", delA), "not_found", "walled readVersion at the delete");
        assert(unwrapText(await walled.read("plan.md"), "walled read of B").content === "life B one\n", "B reads");
        assert(unwrap(await walled.readVersion("plan.md", b1), "walled readVersion of B").encoding === "text", "B's version reads");
        expectError(await walled.rollback("plan.md", a1), "not_found", "walled rollback to an A version");
        if (walled.versionIds !== undefined) {
          const ids = unwrap(await walled.versionIds("plan.md"), "walled versionIds of B");
          assert(JSON.stringify(ids.ids) === JSON.stringify([b1]) && ids.complete, `walled versionIds: ${JSON.stringify(ids)}`);
        }
        // The full reader sees one continuous History, and may roll back to A.
        const across = unwrap(await store.history("plan.md", { pageSize: 10, cursor: null }), "full history across").items.map((i) => i.versionId);
        assert(JSON.stringify(across.slice(0, 4)) === JSON.stringify([b1, delA, a2, a1]), `full History reads across: ${JSON.stringify(across)}`);
        assert(unwrap(await store.readVersion("plan.md", a1), "full readVersion of A").encoding === "text", "the full reader reads A");

        // delete → restore: the restore bridges the delete — the same document
        // came back, and its History reads whole for everyone.
        const k1 = unwrap(await store.save("keep.md", { content: "kept\n", baseVersionId: "" }, principal), "create K").versionId;
        const delK = unwrap(await ops.remove("keep.md", k1), "delete K").versionId;
        expectError(await walled.history("keep.md", { pageSize: 10, cursor: null }), "not_found", "walled while deleted");
        const back = unwrap(await ops.restore("keep.md"), "restore K").versionId;
        const walledK = unwrap(await walled.history("keep.md", { pageSize: 10, cursor: null }), "walled history after restore").items.map((i) => i.versionId);
        assert(JSON.stringify(walledK.slice(0, 3)) === JSON.stringify([back, delK, k1]), `a restored file's History is whole: ${JSON.stringify(walledK)}`);
        assert(unwrap(await walled.readVersion("keep.md", k1), "walled readVersion after restore").encoding === "text", "its earlier version reads");
      },
    },
    {
      // Issue #1648 (spec D10, D11; review B1/B2): the wall follows the
      // DOCUMENT through renames and restores, not the path name, on every
      // read door; a plain rename of a LIVE document changes nothing.
      name: "a reader outside the deleted-file set (when implemented) never reads a deleted document under any of its former names (B1)",
      slice: "write",
      run: async (make) => {
        const { store, principal, walledReader: walled } = await make();
        const ops = deleteSurface(store);
        if (ops === null || walled === undefined || store.rename === undefined) return;
        const head = async (path: string) => unwrap(await store.read(path), `head via ${path}`).versionId;
        const rename = async (from: string, to: string) =>
          unwrap(await store.rename({ from, to, baseVersionId: await head(from) }), `rename ${from} → ${to}`).versionId;
        const doors = async (path: string, versionId: string) => ({
          history: (await walled.history(path, { pageSize: 20, cursor: null })).ok
            ? unwrap(await walled.history(path, { pageSize: 20, cursor: null }), "h").items.map((i) => i.versionId)
            : "not_found",
          version: (await walled.readVersion(path, versionId)).ok ? "ok" : "not_found",
          ids:
            walled.versionIds === undefined
              ? "absent"
              : (await walled.versionIds(path)).ok
                ? unwrap(await walled.versionIds(path), "ids").ids
                : "not_found",
        });

        // A plain rename of a live document: the old name's versions read as before.
        const r1 = unwrap(await store.save("live-old.md", { content: "live body\n", baseVersionId: "" }, principal), "create").versionId;
        await rename("live-old.md", "live-new.md");
        assert(unwrap(await walled.readVersion("live-old.md", r1), "old-name read of a live document").encoding === "text", "a renamed live document's old name still reads");
        assert(
          unwrap(await walled.history("live-old.md", { pageSize: 20, cursor: null }), "old-name history").items.some((i) => i.versionId === r1),
          "its old-name History still lists it"
        );

        // Rename, then delete the new name: the OLD name's versions are walled too.
        const o1 = unwrap(await store.save("old.md", { content: "secret body\n", baseVersionId: "" }, principal), "create").versionId;
        await rename("old.md", "new.md");
        unwrap(await ops.remove("new.md", await head("new.md")), "delete new.md");
        for (const path of ["old.md", "new.md"]) {
          const seen = await doors(path, o1);
          assert(seen.history === "not_found" && seen.version === "not_found", `${path}: walled after a rename then delete: ${JSON.stringify(seen)}`);
          if (seen.ids !== "absent") assert(seen.ids === "not_found", `${path}: versionIds walled`);
        }
        expectError(await walled.readVersion("never.md", o1), "not_found", "a never-existed path answers alike");
        // The full reader still reads it under its first name.
        assert(unwrap(await store.readVersion("old.md", o1), "full read").encoding === "text", "the full reader reads it");

        // Two renames, then delete: every name walled.
        const c1 = unwrap(await store.save("c1.md", { content: "chain\n", baseVersionId: "" }, principal), "create").versionId;
        await rename("c1.md", "c2.md");
        await rename("c2.md", "c3.md");
        unwrap(await ops.remove("c3.md", await head("c3.md")), "delete c3.md");
        for (const path of ["c1.md", "c2.md", "c3.md"]) {
          expectError(await walled.readVersion(path, c1), "not_found", `${path}: walled after two renames then delete`);
          expectError(await walled.history(path, { pageSize: 20, cursor: null }), "not_found", `${path}: History walled`);
        }

        // Delete, restore, rename away: the document lives on — nothing walled.
        const d1 = unwrap(await store.save("d.md", { content: "restored\n", baseVersionId: "" }, principal), "create").versionId;
        unwrap(await ops.remove("d.md", d1), "delete d.md");
        unwrap(await ops.restore("d.md"), "restore d.md");
        await rename("d.md", "d2.md");
        assert(unwrap(await walled.readVersion("d.md", d1), "read after restore + rename").encoding === "text", "a restored, renamed document's old name reads");

        // Rollback to a version of a deleted document under another name: refused.
        const b1 = unwrap(await store.save("old.md", { content: "a new life\n", baseVersionId: "" }, principal), "re-create old.md").versionId;
        expectError(await walled.rollback("old.md", o1), "not_found", "walled rollback to the deleted document's version");
        const hist = unwrap(await walled.history("old.md", { pageSize: 20, cursor: null }), "walled history of the new life").items.map((i) => i.versionId);
        assert(JSON.stringify(hist) === JSON.stringify([b1]), `only the new life: ${JSON.stringify(hist)}`);

        // A workspace export at a version before the delete omits it for the
        // walled reader (and says nothing of it); the full reader gets it.
        if (walled.exportSnapshot !== undefined && store.exportSnapshot !== undefined) {
          const past = unwrap(await walled.exportSnapshot(o1), "walled export at a past version");
          assert(!past.files.some((f) => f.path === "old.md"), "the deleted document is not in a walled past export");
          const full = unwrap(await store.exportSnapshot(o1), "full export at a past version");
          assert(full.files.some((f) => f.path === "old.md"), "the full reader's past export holds it");
          const now = unwrap(await walled.exportSnapshot(null), "walled export at the head");
          assert(!now.files.some((f) => f.path === "new.md" || f.path === "c3.md"), "no export at the head holds a deleted file");
        }
      },
    },
    {
      name: "binary: save/read round-trips exact non-UTF-8 bytes with no marker fields",
      slice: "binary",
      run: async (make) => {
        const { store, principal } = await make();
        const saved = unwrap(
          await store.save(
            "report.docx",
            { contentBase64: Buffer.from(ZIP_BYTES).toString("base64"), baseVersionId: "" },
            principal
          ),
          "binary create save"
        );
        const read = unwrapBinary(await store.read("report.docx"), "binary read");
        assert(
          Buffer.from(read.bytes).equals(Buffer.from(ZIP_BYTES)),
          "binary read must return the exact saved bytes"
        );
        assert(read.byteSize === ZIP_BYTES.byteLength, `byteSize mismatch: ${read.byteSize}`);
        assert(read.versionId === saved.versionId, "binary read versionId must equal the created versionId");
        assert(
          read.contentHash === binaryContentHash(ZIP_BYTES),
          "binary contentHash must be sha256 over exactly the stored bytes"
        );
        assert(!("markers" in read), "a binary read must carry no marker fields at all");
        assert(!("content" in read), "a binary read must carry no decoded content");
      },
    },
    {
      // toFileContent canonicalizes losslessly-UTF-8 bytes to a STRING, and a
      // small ZIP can be valid UTF-8 — "binary row ⇒ serve bytes" must come
      // from the descriptor, never from the stored value's shape (I2).
      name: "binary: losslessly-UTF-8 bytes under a binary extension still serve exact bytes",
      slice: "binary",
      run: async (make) => {
        const { store, principal } = await make();
        const bytes = Buffer.from("PK not really a zip, but valid UTF-8\n", "utf8");
        unwrap(
          await store.save(
            "plain.docx",
            { contentBase64: bytes.toString("base64"), baseVersionId: "" },
            principal
          ),
          "binary create save (text-shaped)"
        );
        const read = unwrapBinary(await store.read("plain.docx"), "binary read (text-shaped)");
        assert(Buffer.from(read.bytes).equals(bytes), "text-shaped binary doc must round-trip exactly");
        assert(
          read.contentHash === binaryContentHash(bytes),
          "canonicalization must not move the binary contentHash"
        );
      },
    },
    {
      name: "binary: body discipline — wrong content field for the format is bad_request",
      slice: "binary",
      run: async (make) => {
        const { store, principal } = await make();
        const b64 = Buffer.from(ZIP_BYTES).toString("base64");
        expectError(
          await store.save("report.docx", { content: "hello\n", baseVersionId: "" }, principal),
          "bad_request",
          "binary path with content"
        );
        expectError(
          await store.save("plan.md", { contentBase64: b64, baseVersionId: "" }, principal),
          "bad_request",
          "text path with contentBase64"
        );
        expectError(
          await store.save("report.docx", { content: "x", contentBase64: b64, baseVersionId: "" }, principal),
          "bad_request",
          "both content fields"
        );
        expectError(
          await store.save("report.docx", { baseVersionId: "" }, principal),
          "bad_request",
          "neither content field"
        );
        expectError(
          await store.save("report.docx", { contentBase64: "not-base64!!!", baseVersionId: "" }, principal),
          "bad_request",
          "invalid base64"
        );
      },
    },
    {
      // Issue #473 (spec D1/D2): a raster image saves through the document
      // save as bytes — but it stays an ASSET: readable through the asset
      // door, never listed, never read as a document. Before #473 this case
      // pinned #454's refusal; the refusal now covers only .svg (next case).
      name: "binary: an image save creates an asset that is not a document",
      slice: "binary",
      run: async (make) => {
        const { store, principal } = await make();
        for (const [path, bytes] of [
          ["shots/probe.png", IMAGE_PNG],
          ["shots/probe.webp", IMAGE_WEBP],
          ["shots/probe.JPG", IMAGE_JPEG],
          ["shots/probe.gif", IMAGE_GIF],
        ] as const) {
          const saved = unwrap(
            await store.save(path, { contentBase64: Buffer.from(bytes).toString("base64"), baseVersionId: "" }, principal),
            `image save at ${path}`
          );
          assert(saved.versionId !== "", `an image create must name its version (${path})`);
          if (store.readAssetBytes !== undefined) {
            const got = unwrap(await store.readAssetBytes(path), `readAssetBytes ${path}`);
            assert(Buffer.from(got.bytes).equals(Buffer.from(bytes)), `image bytes must round-trip exactly (${path})`);
          }
          // Still not a document: the doc read door answers as for any non-doc.
          assert(!(await store.read(path)).ok, `an image must not read as a document (${path})`);
        }
        const page = unwrap(await store.list({ pageSize: 50, cursor: null }), "list after image saves");
        assert(
          !page.docs.some((d) => d.path.startsWith("shots/")),
          `an image is never listed as a document: ${JSON.stringify(page.docs.map((d) => d.path))}`
        );
      },
    },
    {
      // Issue #473 (spec D4): the document base contract, verbatim, per path.
      name: "binary: an image overwrite follows the document base rules",
      slice: "binary",
      run: async (make) => {
        const { store, principal } = await make();
        const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64");
        const v1 = unwrap(
          await store.save("img/a.png", { contentBase64: b64(IMAGE_PNG), baseVersionId: "" }, principal),
          "create"
        ).versionId;
        const other = Uint8Array.from([...IMAGE_PNG, 0x42]);
        expectError(
          await store.save("img/a.png", { contentBase64: b64(other), baseVersionId: "" }, principal),
          "base_required",
          "overwrite without a base"
        );
        const v2 = unwrap(
          await store.save("img/a.png", { contentBase64: b64(other), baseVersionId: v1 }, principal),
          "overwrite at the current base"
        ).versionId;
        assert(v2 !== v1, "an overwrite with new bytes must produce a new version");
        const same = unwrap(
          await store.save("img/a.png", { contentBase64: b64(other), baseVersionId: v2 }, principal),
          "identical bytes"
        ).versionId;
        assert(same === v2, `identical bytes are an idempotent no-op (got ${same}, want ${v2})`);
        // An unrelated commit moves the tip; a base from before it is still
        // fine while THIS image is unchanged since it.
        unwrap(await store.save("elsewhere.md", { content: "# moved the tip\n", baseVersionId: "" }, principal), "unrelated save");
        const third = Uint8Array.from([...IMAGE_PNG, 0x43]);
        const v3 = unwrap(
          await store.save("img/a.png", { contentBase64: b64(third), baseVersionId: v2 }, principal),
          "stale base, image unchanged since"
        ).versionId;
        // …and refused once the image itself has moved past that base.
        expectStale(
          await store.save("img/a.png", { contentBase64: b64(IMAGE_PNG), baseVersionId: v2 }, principal),
          { staleReason: "document_moved", currentVersionId: v3 },
          "stale base, image changed since"
        );
      },
    },
    {
      // Issue #454 → #473 (spec D5): the refusals that remain name their rule.
      // SVG is script-capable and stays out of every write door; any other
      // image must PROVE its type in its bytes — the extension never vouches.
      name: "binary: an SVG or mistyped image save is refused as bad_request with a detail",
      slice: "binary",
      run: async (make) => {
        const { store, principal } = await make();
        const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>', "utf8").toString("base64");
        const svgDetail = expectDetailedError(
          await store.save("shots/logo.svg", { contentBase64: svg, baseVersionId: "" }, principal),
          "bad_request",
          "svg save"
        );
        assert(/svg/i.test(svgDetail), `detail should name the SVG rule: ${svgDetail}`);
        assert(svgDetail.includes(".docx"), `detail should name what contentBase64 IS for: ${svgDetail}`);

        const mistyped = expectDetailedError(
          await store.save(
            "shots/fake.png",
            { contentBase64: Buffer.from(IMAGE_JPEG).toString("base64"), baseVersionId: "" },
            principal
          ),
          "bad_request",
          "jpeg bytes under .png"
        );
        assert(/PNG/.test(mistyped), `detail should name the expected type: ${mistyped}`);
        const markdown = Buffer.from("# not an image\n", "utf8").toString("base64");
        expectDetailedError(
          await store.save("shots/doc.png", { contentBase64: markdown, baseVersionId: "" }, principal),
          "bad_request",
          "markdown bytes under .png"
        );
        expectDetailedError(
          await store.save("shots/text.png", { content: "\u0089PNG", baseVersionId: "" }, principal),
          "bad_request",
          "an image sent as text content"
        );
        if (store.readAssetBytes !== undefined) {
          for (const path of ["shots/logo.svg", "shots/fake.png", "shots/doc.png", "shots/text.png"]) {
            expectError(await store.readAssetBytes(path), "not_found", `refused image is not stored (${path})`);
          }
        }
      },
    },
    {
      name: "binary: marker ops answer unsupported_format",
      slice: "binary",
      run: async (make) => {
        const { store, principal } = await make();
        const v1 = unwrap(
          await store.save(
            "report.docx",
            { contentBase64: Buffer.from(ZIP_BYTES).toString("base64"), baseVersionId: "" },
            principal
          ),
          "binary create save"
        );
        expectError(
          await store.addMarker(
            "report.docx",
            {
              baseVersionId: v1.versionId,
              type: "comment",
              anchor: { quote: "PK", spliceByteOffset: 2 },
              payload: { text: "no" },
            },
            principal
          ),
          "unsupported_format",
          "addMarker on a binary doc"
        );
        expectError(
          await store.recordApproval(
            "report.docx",
            { decision: "approved", baseVersionId: v1.versionId },
            principal
          ),
          "unsupported_format",
          "recordApproval on a binary doc"
        );
      },
    },
    {
      name: "binary: decoded bytes past the per-file cap are payload_too_large",
      slice: "binary",
      run: async (make) => {
        const ctx = await make();
        assert(
          ctx.maxDocumentBytes !== undefined,
          "the binary slice requires ctx.maxDocumentBytes (the cap the store was built with)"
        );
        // Per-class cap (issue #140): a binary path's ceiling is the OPAQUE
        // cap, not the text `maxDocumentBytes` the store was built with.
        const big = Buffer.alloc(maxDocBytesForPath("big.docx", ctx.maxDocumentBytes) + 1, 0xab);
        expectError(
          await ctx.store.save(
            "big.docx",
            { contentBase64: big.toString("base64"), baseVersionId: "" },
            ctx.principal
          ),
          "payload_too_large",
          "oversize binary save"
        );
      },
    },
    {
      name: "binary: history is newest-first, readVersion and rollback reproduce each version's exact bytes",
      slice: "binary",
      run: async (make) => {
        const { store, principal } = await make();
        const bytesA = Buffer.from(ZIP_BYTES);
        const bytesB = Buffer.concat([Buffer.from(ZIP_BYTES), Buffer.from([0x00, 0xfe, 0x01])]);
        const v1 = unwrap(
          await store.save(
            "report.docx",
            { contentBase64: bytesA.toString("base64"), baseVersionId: "" },
            principal
          ),
          "binary create save"
        );
        const v2 = unwrap(
          await store.save(
            "report.docx",
            { contentBase64: bytesB.toString("base64"), baseVersionId: v1.versionId },
            principal
          ),
          "binary second save"
        );
        const history = unwrap(await store.history("report.docx", { pageSize: 10, cursor: null }), "binary history");
        assert(history.items.length === 2, `expected 2 history items, got ${history.items.length}`);
        assert(history.items[0]!.versionId === v2.versionId, "binary history must be newest-first");

        const old = unwrap(await store.readVersion("report.docx", v1.versionId), "binary readVersion v1");
        assert(old.encoding === "binary", "readVersion of a binary doc must be binary-encoded");
        assert(Buffer.from(old.bytes).equals(bytesA), "readVersion must return the version's exact bytes");

        const outcome = unwrap(await store.rollback("report.docx", v1.versionId), "binary rollback");
        assert(outcome.kind === "restored", `expected restored, got ${outcome.kind}`);
        const read = unwrapBinary(await store.read("report.docx"), "binary read after rollback");
        assert(Buffer.from(read.bytes).equals(bytesA), "rollback must restore the exact prior bytes");
        assert(
          read.versionId !== v1.versionId && read.versionId !== v2.versionId,
          "binary rollback must append a NEW version"
        );
        assert(
          read.contentHash === binaryContentHash(bytesA),
          "the restored version's hash must equal the original bytes' hash"
        );
      },
    },
    {
      name: "binary: saving byte-identical content is an idempotent no-op",
      slice: "binary",
      run: async (make) => {
        const { store, principal } = await make();
        const b64 = Buffer.from(ZIP_BYTES).toString("base64");
        const v1 = unwrap(
          await store.save("report.docx", { contentBase64: b64, baseVersionId: "" }, principal),
          "binary create save"
        );
        const again = unwrap(
          await store.save("report.docx", { contentBase64: b64, baseVersionId: v1.versionId }, principal),
          "binary idempotent save"
        );
        assert(again.versionId === v1.versionId, "identical bytes must not produce a new version");
      },
    },
    {
      // I9: an UNREGISTERED binary-ish extension stays a non-document — the
      // markdown fallback trap is closed by the surface gates, not by rows.
      name: "binary: an unregistered extension is not a document at all",
      slice: "binary",
      run: async (make) => {
        const { store, principal } = await make();
        expectError(
          await store.save(
            "archive.zip",
            { contentBase64: Buffer.from(ZIP_BYTES).toString("base64"), baseVersionId: "" },
            principal
          ),
          "bad_request",
          "save at an unregistered extension"
        );
        expectError(await store.read("archive.zip"), "not_found", "read at an unregistered extension");
      },
    },
  ];

  if (opts?.slice === "read") {
    return cases.filter((c) => c.slice === "read");
  }
  return cases;
}

// ---------------------------------------------------------------------------
// Asset slice (issue #73) — for the stores that implement the OPTIONAL
// `readAssetBytes`. Kept out of `docStoreContractCases` on purpose: the method
// is optional on the seam, and a document-only store must stay contract-clean
// without it. Seeding takes raw BYTES, which the document contract's
// string-shaped `seed` cannot express — hence the separate context.
// ---------------------------------------------------------------------------

export interface DocStoreAssetContractContext {
  store: DocStore;
  /** Put exactly these bytes at `path` in the store's workspace. */
  seedAsset(path: string, bytes: Uint8Array): Promise<void>;
  /** The per-file cap this store was built with (the too-large case's subject). */
  maxDocumentBytes: number;
}

export type MakeDocStoreAssetContext = () => Promise<DocStoreAssetContractContext>;

export interface DocStoreAssetContractCase {
  name: string;
  run(make: MakeDocStoreAssetContext): Promise<void>;
}

function assetDoor(ctx: DocStoreAssetContractContext): NonNullable<DocStore["readAssetBytes"]> {
  const read = ctx.store.readAssetBytes;
  assert(read !== undefined, "store does not implement readAssetBytes");
  return read.bind(ctx.store);
}

/**
 * Minimal images for the image-save cases (issue #473): each opens with its
 * format's signature (what the write door checks) and carries a non-UTF-8
 * tail so a store that round-trips through a string would be caught.
 */
const IMAGE_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00, 0x01]);
const IMAGE_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xfe, 0xff]);
const IMAGE_GIF = new Uint8Array([...Buffer.from("GIF89a", "latin1"), 0x01, 0x00, 0xff]);
const IMAGE_WEBP = new Uint8Array([
  ...Buffer.from("RIFF", "latin1"), 0x10, 0x00, 0x00, 0x00, ...Buffer.from("WEBPVP8 ", "latin1"), 0xff,
]);

/** A tiny but genuinely non-UTF-8 PNG-shaped byte string. */
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00, 0x01]);

export function docStoreAssetContractCases(): readonly DocStoreAssetContractCase[] {
  return [
    {
      name: "asset: round-trips raw bytes at a nested path",
      run: async (make) => {
        const ctx = await make();
        await ctx.seedAsset("screenshots/nested/shot.png", PNG_BYTES);
        const read = assetDoor(ctx);
        const got = unwrap(await read("screenshots/nested/shot.png"), "readAssetBytes");
        assert(
          Buffer.from(got.bytes).equals(Buffer.from(PNG_BYTES)),
          `asset bytes must round-trip exactly: ${JSON.stringify(Array.from(got.bytes))}`
        );
      },
    },
    {
      name: "asset: UTF-8-decodable bytes under an asset extension still serve exactly",
      run: async (make) => {
        // The version layer canonicalizes UTF-8-valid content to a STRING
        // (toFileContent), so a store reading from a snapshot must go through
        // the bytes rule rather than assuming it holds a Uint8Array.
        const ctx = await make();
        const bytes = Buffer.from("GIF89a — not really a gif\n", "utf8");
        await ctx.seedAsset("plain.gif", bytes);
        const read = assetDoor(ctx);
        const got = unwrap(await read("plain.gif"), "readAssetBytes (text-shaped asset)");
        assert(Buffer.from(got.bytes).equals(bytes), "text-shaped asset bytes must round-trip exactly");
      },
    },
    {
      name: "asset: a non-asset extension is not_found, even when it exists",
      run: async (make) => {
        const ctx = await make();
        await ctx.seedAsset("secret.md", Buffer.from("# a document\n", "utf8"));
        const read = assetDoor(ctx);
        // The asset door serves images and nothing else — a document reached
        // through it must be indistinguishable from an absent file.
        expectError(await read("secret.md"), "not_found", "document via the asset door");
        expectError(await read("notes.txt"), "not_found", "non-asset extension via the asset door");
      },
    },
    {
      name: "asset: an absent or unsafe path is not_found",
      run: async (make) => {
        const ctx = await make();
        const read = assetDoor(ctx);
        expectError(await read("missing.png"), "not_found", "absent asset");
        // Seeded, so a store that refuses it only because the file is absent
        // cannot pass this case: `.git` resolves INSIDE the workspace root, so
        // path confinement alone accepts it — only isSafeRelativePath refuses.
        await ctx.seedAsset(".git/hooks/evil.png", PNG_BYTES);
        for (const unsafe of ["../escape.png", ".git/hooks/evil.png", "/abs.png"]) {
          expectError(await read(unsafe), "not_found", `unsafe asset path ${unsafe}`);
        }
      },
    },
    {
      name: "asset: past the per-file cap is payload_too_large",
      run: async (make) => {
        const ctx = await make();
        // Assets are opaque-class (issue #140): the opaque ceiling governs.
        const big = Buffer.alloc(maxDocBytesForPath("big.png", ctx.maxDocumentBytes) + 1, 0xab);
        await ctx.seedAsset("big.png", big);
        const read = assetDoor(ctx);
        expectError(await read("big.png"), "payload_too_large", "oversize asset");
      },
    },
  ];
}
