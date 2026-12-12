export declare const COMMENT_TEXT: string;
export declare const TODO_LINE: RegExp;

export interface RunAgentOptions {
  /** The server's MCP endpoint, e.g. `http://127.0.0.1:4400/mcp`. */
  url: string;
  /** A `dm_agt_` agent token. */
  token: string;
  /** A workspace id or its display name. */
  workspace: string;
  /** The document to read; the first `.md` in the workspace when omitted. */
  path?: string;
  log?: (line: string) => void;
}

export declare function runAgent(opts: RunAgentOptions): Promise<{ workspaceId: string; path: string; commented: number }>;
