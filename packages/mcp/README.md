# @draftmesh/mcp

Contributor documentation for the MCP implementation: the tool contract and
`DocStore` adapter (`src/server.ts`, `src/surface.ts`, `src/registry.ts`) that
the hosted door (`/mcp`, `apps/daemon/src/cloud/agent-mcp.ts`) serves over
streamable HTTP, plus the CLI's verb table (`src/cli/verbs.ts`) derived from
the same registry.

DraftMesh is hosted-only (ADR-040, #1407): the local daemon's `/v1/mcp` door,
the `draftmesh-mcp` stdio shim and its daemon launcher are deleted, and with
them the tools only that door served (`register_workspace`, `connect_cloud`,
`watch_reviews` and the credential-less `complete_task`).

Reads **and writes** (AGENT-002 shipped): alongside the read tools below the
server registers `add_comment`, `ask_question`, `reply_to_marker`, `answer_question`,
`set_marker_status`, `suggest_edit`, `request_sign_off`, `save_doc`, and
`describe_doc` (optional: a one-line summary for the workspace map, bound to
the `contentHash` the agent read — it lands in the map cache, never in the
document, and shows only while the document still has that content), plus conditionally
`create_workspace`, the link tools, the diagnostics pair, the receiver pair
and the task-scoped `complete_task`. Accepting suggestions requires explicit delegated permission. Approvals,
rollback and share management remain human operations.

`save_doc` also writes **images** (issue #473): a `.png`/`.jpg`/`.jpeg`/`.gif`/`.webp`
path takes its bytes as `contentBase64`, checked on the magic bytes (the extension
never vouches), under the same create / `baseVersionId` / 412 rules as a document —
`read_asset`'s `versionId` is the base for an overwrite. An image stays an asset: it
is never listed or read as a document, the result has no `uiUrl`, and `.svg` is
refused (it can carry script). Embed it with a relative `![](…)` link.

## The read tools

| Tool | What it returns |
| --- | --- |
| `list_workspaces` | The workspaces available to this user. Not paginated. When known, a row carries `docCount`, `entryDoc` (its root README/index document) and `agentGuides` (a root `AGENTS.md` / `CLAUDE.md`, to read before working there) from the workspace map — absent until a map has been read for that workspace. Rows are compact by default (no render-only `writesNotice`, no `looksLike`, `preexistingGitDetected` only when true); `verbose: true` returns every field. |
| `read_workspace_map` | The workspace's table of contents: every document's title and one-line summary, grouped by folder, derived automatically from the documents (a frontmatter `title:`/`description:` or a folder's README wins when present, never required; a folder's `AGENTS.md` / `CLAUDE.md` is surfaced as `agentGuides` to read first; a document with no real opening paragraph gets, where the semantic index already holds it, the opening sentence of its most representative section — `summarySource: "passage"`). `path` scopes to a folder or, for a document, returns its heading outline with a slug per heading; `depth` expands subfolders; `format: "markdown"` (default, served as the text block) or `"json"` (the `GET …/map` object). `partial: true` means the sweep ran out of time — retry shortly. `changedSince: <versionId>` (a `versionId` an earlier `read_doc` reported) lists only the documents changed or added since that version — folder counts stay whole and `changedCount` says how many changed workspace-wide; listed only where the server has a change feed (no hosted composition supplies one today, so the hosted door does not advertise it), still accepted and refused as `bad_request` elsewhere, and `not_found` for a versionId the workspace's history does not hold. |
| `list_docs` | The documents in one workspace. **Paginated** — a non-null `nextCursor` means the response is truncated. When known, an entry carries `title` from the workspace map (only where the map's entry still matches the document as listed); absent means not yet known. By default an entry is `path` plus `title`; `verbose: true` adds `byteSize`, `modifiedAt` and `createdAt`. |
| `read_doc` | A document's current content, its markers (comments/questions/answers/suggestions), and its current `versionId`. With `section` (a heading slug from the map's outline) it returns only that heading's span — `section.start`/`end` locate it in the whole document. |
| `read_doc_version` | The content a document had at an earlier `versionId`. |
| `read_asset` | An image file the workspace holds (`.png`/`.jpg`/`.jpeg`/`.gif`/`.webp`): a text block with `{path, contentType, byteSize, contentHash, versionId}` followed by an MCP `image` content block carrying the bytes. Pass `docPath` when your access is per-document — the image is then served only if that document cites it (`![…](path)`). A store with no asset door answers `not_found`, as the `GET …/assets/{path}` route does. |
| `read_history` | A document's saved versions, newest first. **Paginated** — `hasMore` / `nextCursor`. |
| `query_markers` | Markers across a workspace, filtered by `assignedTo` / `mentions` / `status` / `type`. Not paginated. |
| `read_inbox` | Hosted door only, not on a task callback. Threads waiting on the caller across every workspace (or one `workspaceId`) the credential already reads: an open marker assigned to them (`reason: "assigned"`), one that mentions them and whose last word is not theirs (`mentioned`), their own open thread whose last reply is someone else's (`replied`), or their resolved question whose answer is someone else's (`answered`, last 14 days unless `since` is given). Each row describes the newest record in the thread that concerns the caller and carries `ws`, `path`, `markerId`, `type`, `reason`, `at`, `from`, `text` (500 characters at most), `quote` (160), a `versionId` to reply against, `ownerTenantId` on a workspace someone else shared, and a `uiUrl`. **Paginated** and bounded per call: follow a non-null `nextCursor` even when a page is short or empty (a poll that stops early starts, next time, where it stopped). `asOf` is an opaque version watermark: passed back as `since`, it returns the threads whose marker changed in the version store since then (a reassign, a reopen, a reply), whatever their timestamps say. Delivery is at least once: a repeated `markerId` is an update. Read-only: nothing is marked seen. |
| `search_docs` | Documents in a workspace matching a query, by filename fuzzy match (`mode: "name"`) or full text (`mode: "text"`, with a snippet). Ranked, capped at `limit` (default 10), scores rounded to 3 decimals, with `truncated: true` only when more matched than were returned. `verbose: true` adds each hit's character `offset` and `matchCount` and always states `truncated`. `mode: "semantic"` matches by meaning on hosts that wired a semantic searcher (the local daemon and cloud host both do; `indexing: true` with no hits means the index is still building — retry shortly). On a host without one it is refused, never silently downgraded to text. |
| `find_questions` | What one document still needs decided: its open `question` markers (`openQuestions`, with `open`/`resolved` counts) plus `candidates` — questions sitting in the prose that nobody has tracked yet (read-only detection; nothing is written). Track one with `ask_question`, passing the candidate's `quote` and `spliceByteOffset` as the `anchor`. |

Versions are opaque `versionId`s throughout — there is no repository vocabulary in any tool name, schema, or output.

## Resources

The workspace map is also served as an MCP **resource**, so a harness that offers a server's resources as attachable context can offer "the map of workspace X" without a tool call. Registered on every door (it needs only the surface, exactly as `read_workspace_map` does); no prompts are registered.

| URI | What it serves |
| --- | --- |
| `draftmesh://workspaces/{workspaceId}/map` | The workspace's map — byte-for-byte the markdown `read_workspace_map` returns with its defaults (root, depth 1). `resources/list` enumerates one of these per workspace the caller can see, named by the workspace's folder path. |
| `draftmesh://workspaces/{workspaceId}/map/{+path}` | One folder of the map, or — for a document path — that document's heading outline, as the tool's `path` returns. Not enumerated (a scope is any path in any workspace); percent-encode path segments that need it. |

Both are `text/markdown`, go through the same engine call and the same workspace-grained authorization as the tool (a document-scoped grant fails closed here too), and a refusal is the shared `{code, action, message, retryable}` envelope — carried in the JSON-RPC error's `data`, since a resource read has no `isError` result shape. `depth`, `format: "json"` and `changedSince` are not expressible in a URI; use the tool for those.
