// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { DaemonRequest } from "../src/connection/connection-store";
import type { InstanceCaller } from "../src/settings/instance-caller";
import { AgentsSection } from "../src/settings/agents-section";

const CMD = "claude mcp add --transport http draftmesh 'http://localhost:4000/mcp' --header 'Authorization: Bearer dm_rawAGENT'";

type Agent = { id: string; name: string; role: string; worksFor: string | null; createdBy: string; createdAt: number; disabled: boolean; disabledAt: number | null };
type Token = {
  id: string;
  kind: string;
  prefix: string;
  name: string;
  memberId: string | null;
  agentId: string | null;
  createdBy: string;
  createdAt: number;
  expiresAt: number | null;
  lastUsedAt: number | null;
  revokedAt: number | null;
};

const agentRow = (over: Partial<Agent>): Agent => ({
  id: "a1",
  name: "Bot",
  role: "collaborator",
  worksFor: null,
  createdBy: "m1",
  createdAt: Date.UTC(2026, 0, 2),
  disabled: false,
  disabledAt: null,
  ...over,
});
const tokenRow = (over: Partial<Token>): Token => ({
  id: "t1",
  kind: "pat",
  prefix: "dm_abc",
  name: "laptop",
  memberId: "m1",
  agentId: null,
  createdBy: "m1",
  createdAt: Date.UTC(2026, 0, 3),
  expiresAt: null,
  lastUsedAt: null,
  revokedAt: null,
  ...over,
});

const OWNER: InstanceCaller = { status: "ready", memberId: "m1", role: "owner", displayName: "Ada", authMode: "session" };
const COMMENTER: InstanceCaller = { status: "ready", memberId: "m2", role: "commenter", displayName: "Cy", authMode: "session" };

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

type Call = { path: string; method: string; body: unknown };

function server(opts: { agents?: Agent[]; tokens?: Token[]; allTokens?: Token[]; agentPost?: () => Response } = {}) {
  let agents = [...(opts.agents ?? [agentRow({}), agentRow({ id: "a2", name: "Helper", role: "reader", worksFor: "m2" })])];
  const calls: Call[] = [];
  const request = vi.fn<DaemonRequest>(async (path, init) => {
    const method = init?.method ?? "GET";
    const body = init?.body !== undefined ? JSON.parse(init.body) : undefined;
    calls.push({ path, method, body });
    if (path === "/v1/instance/members" && method === "GET") {
      return json(200, {
        members: [
          { id: "m1", email: null, displayName: "Ada", role: "owner", disabled: false, createdAt: 1 },
          { id: "m2", email: null, displayName: "Cy", role: "commenter", disabled: false, createdAt: 1 },
        ],
      });
    }
    if (path === "/v1/instance/agents" && method === "GET") return json(200, { agents });
    if (path === "/v1/instance/agents" && method === "POST") {
      if (opts.agentPost) return opts.agentPost();
      const b = body as { name: string; role?: string };
      const created = agentRow({ id: "a9", name: b.name, role: b.role ?? "collaborator" });
      agents = [...agents, created];
      return json(201, { agent: created, token: "dm_rawAGENT", mcpCommand: CMD });
    }
    const agentMatch = /^\/v1\/instance\/agents\/([^/]+)$/.exec(path);
    if (agentMatch && method === "PATCH") {
      const id = agentMatch[1]!;
      const patch = body as { role?: string; disabled?: boolean };
      agents = agents.map((a) =>
        a.id === id
          ? { ...a, ...(patch.role ? { role: patch.role } : {}), ...(patch.disabled !== undefined ? { disabled: patch.disabled, disabledAt: patch.disabled ? 9 : null } : {}) }
          : a,
      );
      return json(200, { agent: agents.find((a) => a.id === id) });
    }
    if (path === "/v1/instance/tokens" && method === "GET") return json(200, { tokens: opts.tokens ?? [tokenRow({})] });
    if (path === "/v1/instance/tokens?all=1" && method === "GET") return json(200, { tokens: opts.allTokens ?? [] });
    if (path === "/v1/instance/tokens" && method === "POST") {
      const b = body as { name: string };
      return json(201, { token: tokenRow({ id: "t9", name: b.name, prefix: "dm_new" }), rawToken: "dm_rawPAT" });
    }
    if (/^\/v1\/instance\/tokens\/[^/]+$/.test(path) && method === "DELETE") return json(200, { ok: true });
    return json(404, { code: "not_found", message: "Not found" });
  });
  return { request, calls };
}

let writeText: ReturnType<typeof vi.fn>;
beforeEach(() => {
  writeText = vi.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
});
afterEach(() => {
  cleanup();
});

describe("AgentsSection", () => {
  it("an owner adds an agent: the token and the exact mcpCommand show once, Copy writes the command, Done clears both", async () => {
    const { request, calls } = server();
    render(<AgentsSection request={request} caller={OWNER} />);
    await screen.findByText("Helper");
    expect((screen.getByLabelText("Role") as HTMLSelectElement).value).toBe("collaborator");

    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Scribe" } });
    fireEvent.click(screen.getByRole("button", { name: "Add agent" }));

    await screen.findByText("Copy this now. It is shown once.");
    expect(calls.find((c) => c.method === "POST" && c.path === "/v1/instance/agents")?.body).toEqual({ name: "Scribe", role: "collaborator" });
    expect((screen.getByLabelText(/Token for Scribe/) as HTMLInputElement).value).toBe("dm_rawAGENT");
    expect(screen.getByText(CMD, { exact: true }).tagName).toBe("PRE");
    expect(screen.getByText("Connect Claude Code:")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Copy command" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(CMD));

    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByText(CMD)).toBeNull();
    expect(document.body.innerHTML).not.toContain("dm_rawAGENT");
    // The new agent is listed.
    expect(screen.getByText("Scribe")).toBeTruthy();
  });

  it("shows the server's detail on a 409 name-taken", async () => {
    const { request } = server({
      agentPost: () => json(409, { code: "already_exists", message: "Exists", detail: "An active agent already has that name." }),
    });
    render(<AgentsSection request={request} caller={OWNER} />);
    await screen.findByText("Helper");
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Bot" } });
    fireEvent.click(screen.getByRole("button", { name: "Add agent" }));
    expect(await screen.findByText("An active agent already has that name.")).toBeTruthy();
  });

  it("a role change PATCHes the agent", async () => {
    const { request, calls } = server();
    render(<AgentsSection request={request} caller={OWNER} />);
    await screen.findByText("Helper");
    fireEvent.change(screen.getByLabelText("Role for Bot"), { target: { value: "reviewer" } });
    await waitFor(() => expect(calls.some((c) => c.method === "PATCH")).toBe(true));
    const patch = calls.find((c) => c.method === "PATCH")!;
    expect(patch.path).toBe("/v1/instance/agents/a1");
    expect(patch.body).toEqual({ role: "reviewer" });
    await waitFor(() => expect((screen.getByLabelText("Role for Bot") as HTMLSelectElement).value).toBe("reviewer"));
  });

  it("Disable asks first, then PATCHes disabled:true; disabling is final (no Enable)", async () => {
    const { request, calls } = server();
    render(<AgentsSection request={request} caller={OWNER} />);
    await screen.findByText("Helper");
    const row = document.querySelector('[data-dm-agent-row="a1"]') as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: "Disable" }));
    expect(within(row).getByText("Disable Bot? Its tokens stop working, and it can't be turned back on.")).toBeTruthy();
    expect(calls.some((c) => c.method === "PATCH")).toBe(false);

    fireEvent.click(within(row).getByRole("button", { name: "Cancel" }));
    expect(within(row).queryByText(/Its tokens stop working/)).toBeNull();

    fireEvent.click(within(row).getByRole("button", { name: "Disable" }));
    const group = within(row).getByRole("group", { name: "Confirm disabling Bot" });
    fireEvent.click(within(group).getByRole("button", { name: "Disable" }));
    await within(row).findByText("Disabled");
    expect(calls.find((c) => c.method === "PATCH")?.body).toEqual({ disabled: true });

    // Disable revokes every token the agent holds, and no route mints it a new
    // one, so an "Enable" would show an active agent that can never sign in
    // and still holds its name against a replacement. Disabling is final.
    expect(within(row).queryByRole("button", { name: "Enable" })).toBeNull();
    expect(within(row).queryByRole("button", { name: "Disable" })).toBeNull();
    expect(calls.some((c) => c.method === "PATCH" && (c.body as { disabled?: boolean }).disabled === false)).toBe(false);
  });

  it("a commenter sees the list without Add or role controls, but manages personal tokens", async () => {
    const { request, calls } = server();
    render(<AgentsSection request={request} caller={COMMENTER} />);
    await screen.findByText("Helper");
    expect(screen.queryByRole("button", { name: "Add agent" })).toBeNull();
    expect(screen.queryByLabelText("Role for Bot")).toBeNull();
    expect(screen.queryByRole("button", { name: "Disable" })).toBeNull();
    expect(screen.queryByText("Show all tokens on this server")).toBeNull();
    // Works-for resolves the member's display name.
    expect(screen.getByText(/Works for Cy/)).toBeTruthy();

    expect(screen.getByText("Your personal tokens")).toBeTruthy();
    await screen.findByText("laptop");
    fireEvent.change(screen.getByLabelText("Token name"), { target: { value: "ci" } });
    fireEvent.click(screen.getByRole("button", { name: "Create token" }));
    await screen.findByText("Copy this now. It is shown once.");
    expect((screen.getByLabelText(/^Token ci/) as HTMLInputElement).value).toBe("dm_rawPAT");
    // ttlDays is omitted when the field is blank.
    expect(calls.find((c) => c.method === "POST" && c.path === "/v1/instance/tokens")?.body).toEqual({ name: "ci" });

    fireEvent.click(screen.getByRole("button", { name: "Copy token" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("dm_rawPAT"));
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(document.body.innerHTML).not.toContain("dm_rawPAT");
  });

  it("sends ttlDays when it is a positive integer, and refuses a bad value without sending", async () => {
    const { request, calls } = server();
    render(<AgentsSection request={request} caller={COMMENTER} />);
    await screen.findByText("laptop");
    fireEvent.change(screen.getByLabelText("Token name"), { target: { value: "ci" } });
    fireEvent.change(screen.getByLabelText("Expires after (days)"), { target: { value: "0" } });
    fireEvent.click(screen.getByRole("button", { name: "Create token" }));
    expect(await screen.findByText(/whole number of days/)).toBeTruthy();
    expect(calls.some((c) => c.method === "POST")).toBe(false);

    fireEvent.change(screen.getByLabelText("Expires after (days)"), { target: { value: "30" } });
    fireEvent.click(screen.getByRole("button", { name: "Create token" }));
    await screen.findByText("Copy this now. It is shown once.");
    expect(calls.find((c) => c.method === "POST")?.body).toEqual({ name: "ci", ttlDays: 30 });
  });

  it("shows only active personal tokens with prefix, and Revoke DELETEs and removes the row", async () => {
    const { request, calls } = server({
      tokens: [
        tokenRow({}),
        tokenRow({ id: "t2", name: "old", revokedAt: 5 }),
        tokenRow({ id: "t3", name: "agentish", kind: "agent", agentId: "a1", memberId: null }),
      ],
    });
    render(<AgentsSection request={request} caller={COMMENTER} />);
    await screen.findByText("laptop");
    expect(screen.queryByText("old")).toBeNull();
    expect(screen.queryByText("agentish")).toBeNull();
    expect(screen.getByText("dm_abc…")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Revoke laptop" }));
    await waitFor(() => expect(screen.queryByText("laptop")).toBeNull());
    expect(calls.find((c) => c.method === "DELETE")?.path).toBe("/v1/instance/tokens/t1");
  });

  it("the owner 'show all' toggle requests ?all=1 and names each token's owner", async () => {
    const { request, calls } = server({
      allTokens: [
        tokenRow({}),
        tokenRow({ id: "t4", name: "bot-token", kind: "agent", agentId: "a2", memberId: null }),
        tokenRow({ id: "t5", name: "cy-token", memberId: "m2" }),
      ],
    });
    render(<AgentsSection request={request} caller={OWNER} />);
    await screen.findByText("laptop");
    expect(calls.some((c) => c.path === "/v1/instance/tokens?all=1")).toBe(false);
    fireEvent.click(screen.getByLabelText("Show all tokens on this server"));
    await screen.findByText("bot-token");
    expect(calls.some((c) => c.path === "/v1/instance/tokens?all=1")).toBe(true);
    const owners = (name: string) => (screen.getByText(name).closest("tr") as HTMLElement).children[1]!.textContent;
    expect(owners("bot-token")).toBe("Helper");
    expect(owners("cy-token")).toBe("Cy");
    expect(owners("laptop")).toBe("Ada");
  });

  it("a loading caller shows Loading…; an unknown caller sees the list with no controls or tokens", async () => {
    const { request } = server();
    const { unmount } = render(<AgentsSection request={request} caller={{ status: "loading" }} />);
    expect(screen.getByText("Loading…")).toBeTruthy();
    unmount();
    render(<AgentsSection request={request} caller={{ status: "unknown", authMode: "session" }} />);
    await screen.findByText("Helper");
    expect(screen.queryByRole("button", { name: "Add agent" })).toBeNull();
    expect(screen.queryByText("Your personal tokens")).toBeNull();
  });

  it("a failed agent list shows the error and Try again reloads", async () => {
    let fail = true;
    const { request: base } = server();
    const request = vi.fn<DaemonRequest>(async (path, init) => {
      if (path === "/v1/instance/agents" && fail) return json(500, { code: "server_error", message: "Something broke" });
      return base(path, init);
    });
    render(<AgentsSection request={request} caller={COMMENTER} />);
    expect(await screen.findByText("Something broke")).toBeTruthy();
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Helper")).toBeTruthy();
  });

  it("an owner under authMode none sees the controls", async () => {
    const { request } = server();
    render(<AgentsSection request={request} caller={{ ...OWNER, authMode: "none" }} />);
    await screen.findByText("Helper");
    expect(screen.getByRole("button", { name: "Add agent" })).toBeTruthy();
  });
});
