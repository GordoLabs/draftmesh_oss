// Single auth seam the document routes call. A composition supplies the
// `Authorize` implementation; the OSS host's is allow-all, because its front
// listener (who is calling) and doc-access + the policy decorator (what they
// may do) are the authority.

export interface AuthorizeInput {
  sessionToken: string | null;
  /**
   * `null` when no workspace can be resolved at auth time (e.g. the
   * conflict-resolve route before the conflict store lands).
   */
  targetWorkspaceId: string | null;
  action: "read" | "commit";
}

export type AuthorizeOutcome<R> =
  | { status: "unauthorized" }
  | { status: "member_suspended" }
  | { status: "not_found" }
  | { status: "forbidden" }
  | { status: "ok"; result: R };

export type Authorize = <R>(
  input: AuthorizeInput,
  handler: () => Promise<R>,
) => Promise<AuthorizeOutcome<R>>;
