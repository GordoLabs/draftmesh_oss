// ---------------------------------------------------------------------------
// #1001, #1407: which DraftMesh site this invocation talks to, and with what.
//
// DraftMesh is hosted-only (ADR-040), so every document verb runs against the
// hosted `/v1` routes, authenticated by a personal API token (`dm_pat_`) or a
// registered agent credential (`dm_agt_`) — or by nothing at all, when the
// harness's egress proxy attaches the token after the request leaves the VM
// (a Claude Code network secret). Design: specs/hosted-cli-mode-design.md.
//
// The origin comes from `--origin <url>` (first argument only), else
// DRAFTMESH_API_ORIGIN, else a stored credential's origin. With none of them
// there is nothing to talk to, and the selection says so (`unconfigured`);
// nothing is ever guessed. The token comes from DRAFTMESH_API_TOKEN, else a
// stored credential minted for the SAME origin — never from a flag (a flag
// lands in shell history and the process list), and a stored token never
// travels to another origin.
//
// This module has no imports, so the entry pays nothing for it. The stored
// credential is read by the caller and passed in (`selectHostedMode`'s third
// parameter); `draftmesh login` writes it.
// ---------------------------------------------------------------------------

export const API_ORIGIN_ENV = "DRAFTMESH_API_ORIGIN";
export const API_TOKEN_ENV = "DRAFTMESH_API_TOKEN";
export const ORIGIN_FLAG = "--origin";

/** The two prefixed bearer kinds the hosted `/v1` token gate accepts. */
const API_TOKEN_SHAPE = /^dm_(?:pat|agt)_\S+$/;

const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

export interface HostedTarget {
  /** Scheme, host and port only: `https://docs.example.com`. */
  origin: string;
  /** The bearer to send, or null to send the request bare (a proxy attaches it). */
  token: string | null;
  /** Where the origin came from, for messages. */
  source: "flag" | "env" | "credentials";
  /**
   * Set only when the token came from the stored credential rather than
   * DRAFTMESH_API_TOKEN, so messages can name where it came from.
   */
  tokenSource?: "credentials";
}

/**
 * The credential `draftmesh login` stores, as the caller read it: the origin
 * it was minted for and its bearer. The caller validates the file (owner,
 * mode, shape) before passing it here; this module only applies precedence.
 */
export interface StoredCredential {
  origin: string;
  token: string;
}

export type HostedSelection =
  /** No --origin, no DRAFTMESH_API_ORIGIN and no stored credential: nothing to talk to. */
  | { kind: "unconfigured"; argv: string[] }
  | { kind: "hosted"; argv: string[]; target: HostedTarget }
  | { kind: "invalid"; argv: string[]; message: string; source: "flag" | "env" | "credentials" };

/**
 * Scheme + host + port of a hosted origin, or an error message. HTTPS only,
 * except plain HTTP to loopback (a dev cloud host or a test server on this
 * machine): a bearer must never cross a network in clear text. A path, query,
 * fragment or userinfo is refused rather than dropped — `https://host/v1`
 * would otherwise silently mean `https://host`, and a password in the URL
 * would otherwise be printed back in messages.
 */
export function parseHostedOrigin(raw: string): { ok: true; origin: string } | { ok: false; message: string } {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { ok: false, message: `${API_ORIGIN_ENV} / ${ORIGIN_FLAG} must be a URL such as https://docs.example.com.` };
  }
  if (url.username !== "" || url.password !== "") {
    return { ok: false, message: `The DraftMesh origin must not carry a user name or password; put the token in ${API_TOKEN_ENV}.` };
  }
  if ((url.pathname !== "/" && url.pathname !== "") || url.search !== "" || url.hash !== "") {
    return { ok: false, message: `The DraftMesh origin is the site address only (${url.origin}), without a path, query or fragment.` };
  }
  if (url.protocol === "https:") return { ok: true, origin: url.origin };
  if (url.protocol === "http:" && LOOPBACK_HOSTNAMES.has(url.hostname)) return { ok: true, origin: url.origin };
  return { ok: false, message: `The DraftMesh origin must use https:// (plain http:// is accepted for this computer's loopback address only).` };
}

/**
 * Decide the door for one invocation and take `--origin` off the argument
 * list, so every parser downstream sees exactly what it saw before. The flag
 * is honoured only as the FIRST argument (`draftmesh --origin <url> doc read
 * …`): anywhere later it could be the value of another flag or a search
 * query, and an agent-built command line must never be able to point the
 * token at another host that way. The flag wins over the variable. An empty
 * variable counts as unset.
 */
export function selectHostedMode(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
  /**
   * The stored login credential (`draftmesh login`), or null when there is
   * none. Its origin is the last fallback for the origin; its token is used
   * only when DRAFTMESH_API_TOKEN is unset AND the resolved origin is the one
   * it was minted for.
   */
  stored: StoredCredential | null = null
): HostedSelection {
  let rest = [...argv];
  let flagValue: string | undefined;
  const first = argv[0];
  if (first === ORIGIN_FLAG) {
    const value = argv[1];
    rest = argv.slice(2);
    if (value === undefined || value.startsWith("-")) {
      return {
        kind: "invalid",
        argv: value === undefined ? rest : argv.slice(1),
        source: "flag",
        message: `${ORIGIN_FLAG} needs a value, such as ${ORIGIN_FLAG} https://docs.example.com.`,
      };
    }
    flagValue = value;
  } else if (first !== undefined && first.startsWith(`${ORIGIN_FLAG}=`)) {
    flagValue = first.slice(ORIGIN_FLAG.length + 1);
    rest = argv.slice(1);
  }
  const envValue = env[API_ORIGIN_ENV];
  const envOrigin = envValue !== undefined && envValue.trim() !== "" ? envValue : undefined;
  const raw = flagValue ?? envOrigin ?? stored?.origin;
  if (raw === undefined) return { kind: "unconfigured", argv: rest };

  const origin = parseHostedOrigin(raw);
  const source = flagValue !== undefined ? "flag" : envOrigin !== undefined ? "env" : "credentials";
  if (!origin.ok) return { kind: "invalid", argv: rest, message: origin.message, source };

  const tokenValue = env[API_TOKEN_ENV]?.trim();
  let token: string | null = null;
  if (tokenValue !== undefined && tokenValue !== "") {
    // Never echo the value: it may be a real credential with a typo in it.
    if (!API_TOKEN_SHAPE.test(tokenValue)) {
      return {
        kind: "invalid",
        argv: rest,
        source,
        message: `${API_TOKEN_ENV} is set but is not a DraftMesh API token (dm_pat_… or dm_agt_…). Unset it to send requests without a token, for example when the harness's proxy attaches one.`,
      };
    }
    token = tokenValue;
  } else if (stored !== null) {
    // A stored token goes only to the origin it was minted for.
    const storedOrigin = parseHostedOrigin(stored.origin);
    if (storedOrigin.ok && storedOrigin.origin === origin.origin) {
      return {
        kind: "hosted",
        argv: rest,
        target: { origin: origin.origin, token: stored.token, source, tokenSource: "credentials" },
      };
    }
  }
  return {
    kind: "hosted",
    argv: rest,
    target: { origin: origin.origin, token, source },
  };
}

/** One line naming the site and credential, for `whoami` and refusals. Never includes the token. */
export function describeHostedTarget(target: HostedTarget): string {
  const credential =
    target.token === null
      ? `no ${API_TOKEN_ENV} (requests go bare; a proxy may attach the credential)`
      : target.tokenSource === "credentials"
        ? "the personal API token `draftmesh login` stored"
        : target.token.startsWith("dm_agt_")
        ? `a registered agent credential from ${API_TOKEN_ENV}`
        : `a personal API token from ${API_TOKEN_ENV}`;
  return `hosted mode: ${target.origin}, ${credential}`;
}
