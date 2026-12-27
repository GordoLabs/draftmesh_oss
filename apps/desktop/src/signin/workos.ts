// The addresses WorkOS must know before a server can use its sign-in. The app adds the missing ones
// with the user's API key, and never changes or removes one.
import type { DeploymentSettings } from "../shared/contract";
import { DeployError, type WorkosAddress, type WorkosSetup } from "../shared/internal";
import { fail, requestJson } from "../targets/common";

const API = "https://api.workos.com/user_management";
const PATHS: Record<WorkosAddress["kind"], string> = { redirect: "redirect_uris", signOut: "logout_uris", ai: "authkit_oauth_resources" };
/** 100 to a page: more than any real environment has. */
const MAX_PAGES = 20;

/** What the server at `domain` uses. */
export function workosAddresses({ domain, signIn }: DeploymentSettings): WorkosAddress[] {
  if (signIn.kind !== "workos") return [];
  const site = `https://${domain}`;
  return [
    { kind: "redirect", uri: `${site}/auth/callback` },
    { kind: "signOut", uri: `${site}/auth/login?signed_out=1` },
    // Only a server that knows its AuthKit domain lets AI tools sign in through WorkOS.
    ...(signIn.authkitDomain ? [{ kind: "ai" as const, uri: `${site}/mcp` }] : []),
  ];
}

export function createWorkosSetup(fetchFn: typeof fetch = fetch): WorkosSetup {
  /** The body of a 2xx reply, or null when WorkOS does not let this key do it. */
  async function call(apiKey: string, path: string, body?: object): Promise<any> {
    const key = apiKey.trim();
    const refused = () => fail("WorkOS did not accept the API key.", "Go to the sign-in settings and enter a key from the same environment as the client ID.");
    // A character no header can carry would otherwise look like a network failure.
    if (!/^[\x21-\x7e]+$/.test(key)) throw refused();
    const reply = await requestJson(fetchFn, "WorkOS", `${API}/${path}`, {
      method: body ? "POST" : "GET",
      headers: { authorization: `Bearer ${key}`, accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: "error",
    });
    if (reply.status >= 200 && reply.status < 300) return reply.body ?? {};
    if (reply.status === 401) throw refused();
    if (reply.status === 403 || reply.status === 404) return null;
    const message = typeof reply.body?.message === "string" ? reply.body.message.replaceAll(key, "[hidden]").slice(0, 300) : undefined;
    throw fail(`WorkOS answered with an error (${reply.status}).`, "Wait a minute, then try again.", message);
  }

  async function known(apiKey: string, kind: WorkosAddress["kind"]): Promise<Set<string> | null> {
    const uris = new Set<string>();
    let after = "";
    for (let page = 0; page < MAX_PAGES; page++) {
      const body = await call(apiKey, `${PATHS[kind]}?limit=100${after && `&after=${encodeURIComponent(after)}`}`);
      if (body === null) return null;
      if (!Array.isArray(body.data)) throw fail("WorkOS gave an answer the app does not understand.", "Wait a minute, then try again.");
      for (const item of body.data) if (typeof item?.uri === "string") uris.add(item.uri);
      after = typeof body.list_metadata?.after === "string" ? body.list_metadata.after : "";
      if (!after) break;
    }
    return uris;
  }

  return {
    async check(apiKey, addresses) {
      const result: Awaited<ReturnType<WorkosSetup["check"]>> = { add: [], byHand: [] };
      for (const address of addresses) {
        const uris = await known(apiKey, address.kind);
        if (uris === null) result.byHand.push(address);
        else if (!uris.has(address.uri)) result.add.push(address);
      }
      return result;
    },

    async add(apiKey, addresses) {
      for (const { kind, uri } of addresses) {
        try {
          if ((await call(apiKey, PATHS[kind], { uri })) !== null) continue;
        } catch (error) {
          // Somebody may have added it since the check, or an earlier try did before its answer was lost.
          if (!(error instanceof DeployError) || !(await known(apiKey, kind).catch(() => null))?.has(uri)) throw error;
          continue;
        }
        throw fail("This WorkOS API key may read the addresses, but not add one.", `Add ${uri} in the WorkOS dashboard, or use a key with more access. Then try again.`);
      }
    },
  };
}
