// Author-stamp resolution moved to the shared engine module (CWEB-004) so the
// cloud host's BackendDocStore attributes writes with the SAME rule — this
// module re-exports so existing daemon imports keep working. LocalPrincipal is
// structurally identical to the seam's DocPrincipal, so callers pass it as-is.
export type { AuthorInput, MarkerAuthorStamp, AuthorStamp } from "@draftmesh/engine/docs/author-stamp";
export { apiTokenStampId, resolveAuthorStamp } from "@draftmesh/engine/docs/author-stamp";
