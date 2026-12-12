// Read and search bounds the tool registry states in its input schemas, in a
// module that imports nothing (#1011): the CLI evaluates the registry for
// every verb, and read-projection.ts reaches the workspace map (yaml and the
// markdown parser). read-projection.ts re-exports both.

export const DOC_PAGE_LIMIT = 24 * 1024;

/** search_docs' default hit count on the agent door; /v1 keeps its own default. */
export const AGENT_SEARCH_DEFAULT_LIMIT = 10;
