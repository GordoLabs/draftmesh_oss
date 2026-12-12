// ---------------------------------------------------------------------------
// `@draftmesh/store-github`: a workspace kept in one directory of one GitHub
// branch (`github://owner/repo[/dir][#branch]`). Implements the kit's
// `GitHubAdapterModule`. Opening checks the branch exists and never creates,
// deletes or force-moves one; `close()` only drops caches.
// ---------------------------------------------------------------------------

import { StoreOpenError } from "@draftmesh/store-kit/adapter";
import type { GitHubLocation, OpenedStore, StoreOpenContext } from "@draftmesh/store-kit/adapter";
import { createFetchGitHubApi, GitHubApiError } from "./github-api.js";
import type { GitHubApi } from "./github-api.js";
import { createGitHubBackend } from "./github-backend.js";

export * from "./github-api.js";
export * from "./github-backend.js";

/**
 * The token: env[`tokenEnv`] alone when one is named (no fallback), else DRAFTMESH_GITHUB_TOKEN,
 * else GITHUB_TOKEN. An empty value counts as unset at every step.
 */
export function resolveGitHubToken(location: GitHubLocation, env: StoreOpenContext["env"]): string | null {
  const read = (name: string): string | null => {
    const value = env[name];
    return value === undefined || value === "" ? null : value;
  };
  const named = location.tokenEnv;
  if (named != null) return read(named);
  return read("DRAFTMESH_GITHUB_TOKEN") ?? read("GITHUB_TOKEN");
}

/** An open-time failure as a `StoreOpenError` whose message never carries the API's own text (or a token). */
function openError(err: unknown, location: GitHubLocation, branch: string | null): StoreOpenError {
  const where = `${location.owner}/${location.repo}`;
  if (!(err instanceof GitHubApiError)) {
    return new StoreOpenError(`GitHub repository ${where} could not be opened.`, "unreachable");
  }
  switch (err.code) {
    case "empty_repository":
      return new StoreOpenError(
        `GitHub repository ${where} has no commits yet; push one commit (a README is enough), then restart.`,
        "unsupported"
      );
    case "unauthorized":
    case "forbidden":
      return new StoreOpenError(
        `GitHub refused the token for ${where}; set DRAFTMESH_GITHUB_TOKEN (or ?tokenEnv=) to a token with contents:write.`,
        "unauthorized"
      );
    case "not_found":
      return new StoreOpenError(
        branch === null
          ? `GitHub repository ${where} was not found, or the token cannot see it.`
          : `GitHub branch ${branch} was not found in ${where}; create it first.`,
        "not_found"
      );
    case "unprocessable":
      return new StoreOpenError(`GitHub refused the location ${where}; check the owner, repository and branch.`, "misconfigured");
    case "network":
    case "server":
    case "rate_limited":
    default:
      return new StoreOpenError(`GitHub could not be reached for ${where}; try again later.`, "unreachable");
  }
}

export async function openGitHubStore(input: { location: GitHubLocation; ctx: StoreOpenContext }): Promise<OpenedStore> {
  const { location, ctx } = input;
  const api = createFetchGitHubApi({ token: resolveGitHubToken(location, ctx.env), apiUrl: location.apiUrl });
  return openGitHubStoreWithApi({ location, ctx, api });
}

export async function openGitHubStoreWithApi(input: {
  location: GitHubLocation;
  ctx: StoreOpenContext;
  api: GitHubApi;
}): Promise<OpenedStore> {
  const { location, ctx, api } = input;
  const dir = location.dir.replace(/^\/+|\/+$/g, "");
  if (dir.split("/").some((s) => s === "." || s === "..") || dir.includes("//")) {
    throw new StoreOpenError(`GitHub location ${location.owner}/${location.repo} has an invalid folder.`, "misconfigured");
  }
  let named: string | null = location.ref;
  let branch: string;
  try {
    branch = named ?? (await api.getRepo(location.owner, location.repo)).defaultBranch;
    named = branch;
    const ref = await api.getRef(location.owner, location.repo, branch);
    if (ref === null) {
      throw new StoreOpenError(
        `GitHub branch ${branch} was not found in ${location.owner}/${location.repo}; create it first.`,
        "not_found"
      );
    }
  } catch (err) {
    if (err instanceof StoreOpenError) throw err;
    throw openError(err, location, named);
  }
  const backend = createGitHubBackend({
    api,
    owner: location.owner,
    repo: location.repo,
    branch,
    dir,
    lockKey: `github:${location.owner}/${location.repo}#${branch}:${dir}`,
    log: ctx.log,
  });
  return {
    backend,
    location: `github:${location.owner.toLowerCase()}/${location.repo.toLowerCase()}#${branch}:${dir}`,
    async close() {
      backend.dropCaches();
    },
  };
}
