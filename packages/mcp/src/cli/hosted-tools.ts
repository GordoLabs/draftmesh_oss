// ---------------------------------------------------------------------------
// The tools the `draftmesh` CLI can run against a server. The CLI rebuilds
// each of these over the `/v1` REST routes a token may reach
// (apps/daemon/src/cli/hosted-client.ts). Every other tool answers the token
// gate's `api_token_not_permitted` refusal without a request, so the skill's
// CLI tool reference (reference.ts) lists only these.
//
// Phase 4: the decision verbs (approve, rename, roll back, request sign-off)
// run here too; the server's policy decides who may use them. `delete_doc`
// is deliberately absent: `draftmesh doc delete` is the hand-written verb
// (hosted-dispatch.ts) that calls the same `/v1` DELETE before tool verbs.
//
// One list, read by both: the hosted client dispatches exactly this set, and
// apps/daemon/test/cli-hosted-mode.test.ts holds the two in step.
// ---------------------------------------------------------------------------

export const HOSTED_CLI_TOOLS: ReadonlySet<string> = new Set([
  "list_workspaces",
  "list_docs",
  "read_doc",
  "search_docs",
  "read_workspace_map",
  "read_history",
  "read_doc_version",
  "read_asset",
  "query_markers",
  "find_questions",
  "add_comment",
  "ask_question",
  "suggest_edit",
  "reply_to_marker",
  "answer_question",
  "set_marker_status",
  "decide_suggestion",
  "save_doc",
  "describe_doc",
  "approve_doc",
  "rename_doc",
  "rollback_doc",
  "request_sign_off",
]);
