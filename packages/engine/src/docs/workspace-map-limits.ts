// The workspace map's request bounds, in a module that imports nothing (#1011).
//
// The MCP tool registry states these numbers in read_workspace_map's and
// describe_doc's input schemas, and the CLI evaluates that registry for every
// verb. workspace-map.ts itself pulls in yaml and the markdown parser, so the
// registry imports the numbers from here; workspace-map.ts re-exports them for
// every other reader.

export const WORKSPACE_MAP_DEFAULT_DEPTH = 1;
export const WORKSPACE_MAP_MAX_DEPTH = 4;

/** Contributed summary length cap, in characters, after whitespace collapse. */
export const WORKSPACE_MAP_CONTRIBUTED_CHARS = 240;
