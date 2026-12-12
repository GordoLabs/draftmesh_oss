// The tools the hosted CLI door rebuilds over REST (#1001), in a module of its
// own so the verb help (#1586) can list only these without loading the client.
//
// The list itself lives in packages/mcp (HOSTED_CLI_TOOLS) so the skill's
// generated CLI tool reference (packages/mcp/src/reference.ts) is rendered
// from the same set the client dispatches (#1407, #672). That module has no
// imports, so the entry pays nothing for it.

/**
 * The tools this door rebuilds over REST. Every other tool answers the token
 * gate's own refusal without a request (spec D5).
 */
export { HOSTED_CLI_TOOLS as HOSTED_TOOLS } from "@draftmesh/mcp/cli/hosted-tools";
