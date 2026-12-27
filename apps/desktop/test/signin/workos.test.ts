import { describe, expect, it } from "vitest";
import { createWorkosSetup, workosAddresses } from "../../src/signin/workos";
import { input } from "../main/fakes";

const KEY = "sk_example";
const signIn = { kind: "workos" as const, clientId: "client_example", organizationId: "", joinRole: "commenter" as const, authkitDomain: "example.authkit.app", name: "" };
const ALL = workosAddresses(input({ signIn }));
const BASE = "https://api.workos.com/user_management/";

type Answer = { status: number; body?: unknown };
/** WorkOS with these addresses, by path. `override` answers first. */
function workos(have: Record<string, string[]>, override: (method: string, path: string) => Answer | undefined = () => undefined) {
  const calls: string[] = [];
  const keys = new Set<string | null>();
  const fetchFn = (async (url: string, init: RequestInit) => {
    expect(url.startsWith(BASE)).toBe(true);
    const { pathname, searchParams } = new URL(url);
    const path = pathname.split("/").at(-1)!;
    const method = init.method ?? "GET";
    keys.add(new Headers(init.headers).get("authorization"));
    const uri = init.body ? (JSON.parse(init.body as string) as { uri: string }).uri : "";
    calls.push(`${method} ${path}${uri && ` ${uri}`}`);
    let answer = override(method, path);
    if (!answer && method === "POST") {
      (have[path] ??= []).push(uri);
      answer = { status: 201, body: { uri } };
    }
    if (!answer) {
      // One to a page, to see that every page is read.
      const list = have[path] ?? [];
      const at = Number(searchParams.get("after") ?? 0);
      answer = { status: 200, body: { data: list.slice(at, at + 1).map((u) => ({ uri: u })), list_metadata: { after: at + 1 < list.length ? String(at + 1) : null } } };
    }
    return new Response(answer.body === undefined ? "" : JSON.stringify(answer.body), { status: answer.status });
  }) as typeof fetch;
  return { setup: createWorkosSetup(fetchFn), calls, keys, have };
}

describe("workosAddresses", () => {
  it("has the address for AI tools only with an AuthKit domain, and nothing for other sign-in", () => {
    expect(ALL.map((a) => a.uri)).toEqual([
      "https://docs.example.com/auth/callback", "https://docs.example.com/auth/login?signed_out=1", "https://docs.example.com/mcp",
    ]);
    expect(workosAddresses(input({ signIn: { ...signIn, authkitDomain: "" } }))).toHaveLength(2);
    expect(workosAddresses(input())).toEqual([]);
  });
});

describe("the WorkOS setup", () => {
  it("adds only what is missing, reading every page first", async () => {
    const w = workos({ redirect_uris: ["https://a.example.com/x", "https://b.example.com/x", ALL[0]!.uri] });
    const { add, byHand } = await w.setup.check(` ${KEY}\n`, ALL);
    expect(add.map((a) => a.kind)).toEqual(["signOut", "ai"]);
    expect(byHand).toEqual([]);
    expect(w.calls.some((c) => c.startsWith("POST"))).toBe(false);
    await w.setup.add(KEY, add);
    expect(w.calls.filter((c) => c.startsWith("POST"))).toEqual([`POST logout_uris ${ALL[1]!.uri}`, `POST authkit_oauth_resources ${ALL[2]!.uri}`]);
    expect([...w.keys]).toEqual([`Bearer ${KEY}`]);
    expect(await w.setup.check(KEY, ALL)).toEqual({ add: [], byHand: [] });
  });

  it("leaves to the user what the key may not see", async () => {
    const w = workos({}, (_method, path) => (path === "authkit_oauth_resources" ? { status: 403 } : undefined));
    const { add, byHand } = await w.setup.check(KEY, ALL);
    expect([add.length, byHand.map((a) => a.kind)]).toEqual([2, ["ai"]]);
  });

  it("accepts an address somebody added in the meantime, and no other refusal", async () => {
    const refusing = (method: string): Answer | undefined => (method === "POST" ? { status: 422, body: { message: `no ${KEY}` } } : undefined);
    await workos({ redirect_uris: [ALL[0]!.uri] }, refusing).setup.add(KEY, [ALL[0]!]);
    await expect(workos({}, refusing).setup.add(KEY, [ALL[0]!])).rejects.toMatchObject({ user: { title: "WorkOS answered with an error (422).", detail: "no [hidden]" } });
    await expect(workos({}, (m) => (m === "POST" ? { status: 403 } : undefined)).setup.add(KEY, [ALL[0]!])).rejects.toMatchObject({ user: { hint: expect.stringContaining(ALL[0]!.uri) } });
  });

  it("says so when the key is wrong, before sending one that cannot be a key", async () => {
    await expect(workos({}, () => ({ status: 401 })).setup.check(KEY, ALL)).rejects.toMatchObject({ user: { title: "WorkOS did not accept the API key." } });
    const w = workos({});
    await expect(w.setup.check("two words", ALL)).rejects.toMatchObject({ user: { title: "WorkOS did not accept the API key." } });
    expect(w.calls).toEqual([]);
  });
});
