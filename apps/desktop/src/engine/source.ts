// The repository new servers and updates come from: the public one, a fork, or a copy on a GitHub
// Enterprise server. Only the commit id is read here. The server itself downloads and builds it, and
// the Terraform configuration is always the one this Deployer carries.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { SourceInput, SourceView, UserError } from "../shared/contract";
import { DeployError, type Release, type SecretBox, type Source } from "../shared/internal";
import { writeAtomic } from "./files";

const COMMIT = /^[0-9a-f]{40}$/;
const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9](:\d{1,5})?$/;
const PART = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;
/** What Git allows, less what would need escaping. */
const BRANCH = /^(?!.*(\.\.|\/\/|\.lock(\/|$)))[A-Za-z0-9_][A-Za-z0-9._\/-]{0,199}(?<![./])$/;
const TIMEOUT_MS = 20_000;

/** The fields of a SourceInput that are wrong. */
export class InvalidSource extends DeployError {
  constructor(readonly fields: Record<string, string>) {
    super({ title: "The repository could not be saved.", hint: "Correct the marked fields, then save again." });
  }
}

const refuse = (title: string, hint: string): DeployError => new DeployError({ title, hint });

/** "https://host/owner/name", from any way people write it; null when it is none. */
export function parseRepository(text: string): string | null {
  const trimmed = text.trim().replace(/\/+$/, "").replace(/\.git$/, "");
  const [, scheme, rest] = /^([a-z]+:\/\/)?(.*)$/i.exec(trimmed)!;
  if (scheme && scheme.toLowerCase() !== "https://") return null;
  const parts = rest!.split("/");
  const [name, owner, host = "github.com"] = parts.reverse();
  if (parts.length < 2 || parts.length > 3 || (scheme && parts.length !== 3)) return null;
  const at = host.toLowerCase().replace(/^www\.github\.com$/, "github.com");
  return HOST.test(at) && PART.test(owner!) && PART.test(name!) ? `https://${at}/${owner}/${name}` : null;
}

/** Where the REST API of the repository's GitHub is. */
export function apiOf(repository: string): string {
  const { host, pathname } = new URL(repository);
  const base = host === "github.com" ? "https://api.github.com" : host.endsWith(".ghe.com") ? `https://api.${host}` : `https://${host}/api/v3`;
  return `${base}/repos${pathname}`;
}

interface Saved {
  version: 1;
  repository: string;
  branch: string;
  commit: string | null;
  checkedAt: string | null;
  /** The repository was read with a token. */
  needsToken: boolean;
  /** Encrypted, as base64. */
  token?: string;
}

export interface SourceOptions {
  /** The file it is kept in. */
  path: string;
  box: SecretBox;
  fetchFn: typeof fetch;
  now(): Date;
  /** Until something else is saved. The commit (zeros: none) stands in until the branch has been read. */
  defaults: { repository: string; branch: string; commit: string };
  /** The public repository, for SourceView.isDefault. */
  standard: { repository: string; branch: string };
}

export function createSource(opts: SourceOptions): Source {
  const { path, box, fetchFn, defaults, standard } = opts;
  let saved: Saved = {
    version: 1, repository: defaults.repository, branch: defaults.branch, checkedAt: null, needsToken: false,
    commit: COMMIT.test(defaults.commit) && !/^0+$/.test(defaults.commit) ? defaults.commit : null,
  };
  let token: string | undefined;
  let problem: UserError | null = null;
  try {
    const found = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as Saved : null;
    if (found?.version === 1 && parseRepository(found.repository) === found.repository && BRANCH.test(found.branch)) {
      saved = { ...found, commit: found.commit && COMMIT.test(found.commit) ? found.commit : null };
      if (found.token && box.available()) token = box.decrypt(Buffer.from(found.token, "base64"));
    }
  } catch {
    // An unreadable file, or a token this computer can no longer decrypt: entered again when needed.
  }

  function keep(next: Saved, nextToken: string | undefined): void {
    const { token: _old, ...rest } = next;
    saved = nextToken && box.available() ? { ...rest, token: box.encrypt(nextToken).toString("base64") } : rest;
    token = nextToken;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeAtomic(path, `${JSON.stringify(saved, null, 2)}\n`);
  }

  function request(repository: string, rest: string, accept: string, withToken: string | undefined): Promise<Response> {
    return fetchFn(`${apiOf(repository)}/${rest}`, {
      headers: { accept, "user-agent": "draftmesh-deployer", "x-github-api-version": "2022-11-28", ...(withToken ? { authorization: `Bearer ${withToken}` } : {}) },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  }

  async function newest(repository: string, branch: string, withToken: string | undefined): Promise<string> {
    const { host } = new URL(repository);
    let status: number;
    let body: { object?: { sha?: unknown } } | null;
    try {
      const reply = await request(repository, `git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`, "application/vnd.github+json", withToken);
      status = reply.status;
      body = await reply.json().catch(() => null) as typeof body;
    } catch {
      // Without the cause: it can quote a request header.
      throw refuse(`Could not reach ${host}.`, "Check the address and the internet connection. A GitHub Enterprise server has to be reachable from here, with a valid certificate.");
    }
    const sha = body?.object?.sha;
    if (status === 200 && typeof sha === "string" && COMMIT.test(sha)) return sha;
    if (status === 401) throw refuse(`${host} did not accept the access token.`, "It may have expired. Create a new one and save it here.");
    if (status === 403 || status === 429) {
      throw refuse(`${host} refused the request.`, withToken
        ? "The access token may not read this repository, or there were too many requests. Check the token, or try again in an hour."
        : "There may have been too many requests from your network. Try again in an hour, or save an access token.");
    }
    if (status === 404) {
      throw refuse(`There is no branch "${branch}" in this repository, or it is private.`, withToken
        ? "Check both names, and that the access token may read the contents of this repository."
        : "Check both names. A private repository also needs an access token.");
    }
    throw refuse(`${host} did not answer as GitHub does.`, "Check the address. If it is right, try again in a few minutes.");
  }

  const tokenState = (): SourceView["token"] => (!saved.needsToken ? "none" : token ? "saved" : "missing");
  const askAgain = (): DeployError => refuse("The access token for the repository is not here any more.", "Open the DraftMesh source settings and enter it again.");

  // One at a time, so that a slow look at the old branch can't write over a new choice.
  let last: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const mine = last.then(work);
    last = mine.catch(() => undefined);
    return mine;
  };

  return {
    view: () => ({
      repository: saved.repository, branch: saved.branch, commit: saved.commit, checkedAt: saved.checkedAt, problem, token: tokenState(),
      isDefault: saved.repository.toLowerCase() === standard.repository.toLowerCase() && saved.branch === standard.branch,
    }),

    latest: () => ({ repository: saved.repository, branch: saved.branch, commit: saved.commit }),

    release() {
      if (tokenState() === "missing") throw askAgain();
      if (!saved.commit) {
        throw new DeployError(problem ?? { title: "The DraftMesh source has not been read yet.", hint: "Open the DraftMesh source settings and check for a new version." });
      }
      return { repository: saved.repository, branch: saved.branch, commit: saved.commit, ...(token ? { token } : {}) };
    },

    save: (input) => inTurn(async () => {
      const repository = parseRepository(input.repository);
      const branch = input.branch.trim();
      const given = input.token?.trim();
      const fields = {
        ...(repository ? {} : { repository: "Enter owner/name, or the whole address, such as https://github.example.com/owner/name." }),
        ...(BRANCH.test(branch) ? {} : { branch: "Enter the name of a branch, such as main." }),
        ...(given && !/^[\x21-\x7e]{1,1000}$/.test(given) ? { token: "An access token has no spaces." } : {}),
        // They would break the one line it is passed on in.
        ...(given && /['\\]/.test(given) ? { token: "This does not look like a GitHub access token." } : {}),
      };
      if (!repository || Object.keys(fields).length > 0) throw new InvalidSource(fields);
      // A token is never sent to another repository than the one it was entered for.
      const next = given === undefined ? (repository === saved.repository ? token : undefined) : given || undefined;
      if (given === undefined && repository === saved.repository && tokenState() === "missing") throw new InvalidSource({ token: "Enter the access token again." });
      const commit = await newest(repository, branch, next);
      keep({ version: 1, repository, branch, commit, checkedAt: opts.now().toISOString(), needsToken: next !== undefined }, next);
      problem = null;
    }),

    check: () => inTurn(async () => {
      try {
        if (tokenState() === "missing") throw askAgain();
        const commit = await newest(saved.repository, saved.branch, token);
        keep({ ...saved, commit, checkedAt: opts.now().toISOString() }, token);
        problem = null;
      } catch (error) {
        problem = error instanceof DeployError ? error.user
          : { title: "The newest version could not be saved.", hint: "Check that the disk is not full, then try again." };
      }
    }),

    async hasDeployer({ repository, commit, token: withToken }) {
      try {
        const reply = await request(repository, `contents/Dockerfile?ref=${commit}`, "application/vnd.github.raw+json", withToken);
        return reply.status === 200 ? /^FROM \S+ AS deployer$/m.test(await reply.text()) : reply.status === 404 ? false : null;
      } catch {
        return null;
      }
    },
  };
}
