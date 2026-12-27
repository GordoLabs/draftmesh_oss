// @vitest-environment jsdom
//
// Settings → Members. Invariants asserted here:
//   1. Owner (session) gets role select + Disable on other rows, none on "You".
//   2. Role change PATCHes, shows the new role and reloads the caller.
//   3. Refusals (last owner) show the server's words beside the row.
//   4. Disable confirms first; Enable does not.
//   5. Invite link shown once with Copy; pending list filtered; Revoke DELETEs.
//   6. Commenter and `none` mode: no controls, no invite form, no invites fetch.
//   7. Requests to join: hidden when off and empty; approve sends the picked role and adds the
//      member; decline removes the row; a refusal stays beside its row; unverified is flagged.

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DaemonRequest } from "../src/connection/connection-store";
import type { InstanceCaller } from "../src/settings/instance-caller";

vi.mock("../src/settings/instance-caller", async (orig) => ({
  ...(await orig<typeof import("../src/settings/instance-caller")>()),
  reloadInstanceCaller: vi.fn(),
}));

import { reloadInstanceCaller } from "../src/settings/instance-caller";
import { MembersSection } from "../src/settings/members-section";

type Init = Parameters<DaemonRequest>[1];
type Handler = (path: string, init: Init) => { status: number; body: unknown } | undefined;

const DAY = 86_400_000;

const me = { id: "m-me", email: "me@example.com", displayName: "Me Owner", role: "owner", disabled: false, createdAt: 1 };
const bob = { id: "m-bob", email: "bob@example.com", displayName: "Bob", role: "editor", disabled: false, createdAt: 2 };
const cy = { id: "m-cy", email: null, displayName: "Cy", role: "commenter", disabled: true, createdAt: 3 };

function invite(id: string, over: Record<string, unknown> = {}) {
  return {
    id,
    email: null,
    role: "editor",
    createdBy: me.id,
    createdAt: 10,
    expiresAt: Date.now() + DAY,
    acceptedAt: null,
    acceptedBy: null,
    revokedAt: null,
    ...over,
  };
}

function makeRequest(handler: Handler) {
  return vi.fn(async (path: string, init?: Init) => {
    const method = init?.method ?? "GET";
    const hit = handler(path, init);
    if (hit !== undefined) return new Response(JSON.stringify(hit.body), { status: hit.status });
    if (path === "/v1/instance/members" && method === "GET") return new Response(JSON.stringify({ members: [cy, bob, me] }), { status: 200 });
    if (path === "/v1/instance/invites" && method === "GET") return new Response(JSON.stringify({ invites: [] }), { status: 200 });
    if (path === "/v1/instance/registrations" && method === "GET") {
      return new Response(JSON.stringify({ enabled: false, registrations: [] }), { status: 200 });
    }
    if (path === "/v1/instance/directory" && method === "GET") {
      return new Response(JSON.stringify({ directory: { available: false } }), { status: 200 });
    }
    return new Response(JSON.stringify({ code: "not_found", message: "Not found." }), { status: 404 });
  });
}

const ownerSession: InstanceCaller = { status: "ready", memberId: me.id, role: "owner", displayName: me.displayName, authMode: "session" };

function calls(request: ReturnType<typeof makeRequest>, method: string, path: string) {
  return request.mock.calls.filter(([p, i]) => p === path && (i?.method ?? "GET") === method);
}

function row(id: string): HTMLElement {
  return document.querySelector(`[data-dm-member-row="${id}"]`) as HTMLElement;
}

beforeEach(() => {
  vi.mocked(reloadInstanceCaller).mockClear();
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(navigator, "clipboard");
});

describe("MembersSection", () => {
  it("shows loading, then rows sorted by createdAt with You and Disabled tags", async () => {
    const request = makeRequest(() => undefined);
    render(<MembersSection request={request} caller={ownerSession} />);
    expect(screen.getByText("Loading members…")).toBeTruthy();
    await waitFor(() => expect(row(me.id)).toBeTruthy());
    const ids = Array.from(document.querySelectorAll("[data-dm-member-row]")).map((el) => el.getAttribute("data-dm-member-row"));
    expect(ids).toEqual([me.id, bob.id, cy.id]);
    expect(within(row(me.id)).getByText("You")).toBeTruthy();
    expect(within(row(cy.id)).getByText("Disabled")).toBeTruthy();
    expect(within(row(bob.id)).getByText("bob@example.com")).toBeTruthy();
    expect(within(row(bob.id)).queryByText("You")).toBeNull();
  });

  it("owner in session mode: role select and Disable on other rows, none on the You row", async () => {
    render(<MembersSection request={makeRequest(() => undefined)} caller={ownerSession} />);
    await waitFor(() => expect(row(bob.id)).toBeTruthy());
    expect(within(row(bob.id)).getByRole("combobox", { name: "Role for Bob" })).toBeTruthy();
    expect(within(row(bob.id)).getByRole("button", { name: "Disable" })).toBeTruthy();
    expect(within(row(cy.id)).getByRole("button", { name: "Enable" })).toBeTruthy();
    expect(within(row(me.id)).queryByRole("combobox")).toBeNull();
    expect(within(row(me.id)).queryByRole("button")).toBeNull();
    expect(within(row(me.id)).getByText("Owner")).toBeTruthy();
    expect(screen.getByText(/People who can sign in to this server/)).toBeTruthy();
  });

  it("changing a role PATCHes, shows the new role and reloads the caller", async () => {
    const request = makeRequest((path, init) =>
      path === `/v1/instance/members/${bob.id}` && init?.method === "PATCH"
        ? { status: 200, body: { member: { ...bob, role: "commenter" } } }
        : undefined,
    );
    render(<MembersSection request={request} caller={ownerSession} />);
    await waitFor(() => expect(row(bob.id)).toBeTruthy());
    const select = within(row(bob.id)).getByRole("combobox") as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "commenter" } });
    await waitFor(() => expect((within(row(bob.id)).getByRole("combobox") as HTMLSelectElement).value).toBe("commenter"));
    const patches = calls(request, "PATCH", `/v1/instance/members/${bob.id}`);
    expect(patches).toHaveLength(1);
    expect(JSON.parse(patches[0]![1]!.body!)).toEqual({ role: "commenter" });
    expect(reloadInstanceCaller).toHaveBeenCalledTimes(1);
  });

  it("a 409 last-owner refusal shows the server detail beside the row and keeps the old role", async () => {
    const detail = "That change would leave this server without an active owner: it is the last owner.";
    const request = makeRequest((path, init) =>
      path === `/v1/instance/members/${bob.id}` && init?.method === "PATCH"
        ? { status: 409, body: { code: "already_exists", message: "Already exists.", detail } }
        : undefined,
    );
    render(<MembersSection request={request} caller={ownerSession} />);
    await waitFor(() => expect(row(bob.id)).toBeTruthy());
    fireEvent.change(within(row(bob.id)).getByRole("combobox"), { target: { value: "commenter" } });
    await waitFor(() => expect(within(row(bob.id)).getByText(detail)).toBeTruthy());
    expect((within(row(bob.id)).getByRole("combobox") as HTMLSelectElement).value).toBe("editor");
    expect(reloadInstanceCaller).not.toHaveBeenCalled();
  });

  it("Disable asks for confirmation before the PATCH", async () => {
    const request = makeRequest((path, init) =>
      path === `/v1/instance/members/${bob.id}` && init?.method === "PATCH"
        ? { status: 200, body: { member: { ...bob, disabled: true } } }
        : undefined,
    );
    render(<MembersSection request={request} caller={ownerSession} />);
    await waitFor(() => expect(row(bob.id)).toBeTruthy());
    fireEvent.click(within(row(bob.id)).getByRole("button", { name: "Disable" }));
    expect(within(row(bob.id)).getByText("Disable Bob? They are signed out and their personal tokens stop working.")).toBeTruthy();
    expect(calls(request, "PATCH", `/v1/instance/members/${bob.id}`)).toHaveLength(0);

    // Cancel backs out without a call.
    fireEvent.click(within(row(bob.id)).getByRole("button", { name: "Cancel" }));
    expect(within(row(bob.id)).queryByText(/They are signed out/)).toBeNull();
    expect(calls(request, "PATCH", `/v1/instance/members/${bob.id}`)).toHaveLength(0);

    fireEvent.click(within(row(bob.id)).getByRole("button", { name: "Disable" }));
    fireEvent.click(within(row(bob.id)).getByRole("button", { name: "Yes, disable" }));
    await waitFor(() => expect(within(row(bob.id)).getByText("Disabled")).toBeTruthy());
    const patches = calls(request, "PATCH", `/v1/instance/members/${bob.id}`);
    expect(patches).toHaveLength(1);
    expect(JSON.parse(patches[0]![1]!.body!)).toEqual({ disabled: true });
    expect(within(row(bob.id)).getByRole("button", { name: "Enable" })).toBeTruthy();
    expect(reloadInstanceCaller).toHaveBeenCalledTimes(1);
  });

  it("Enable PATCHes immediately, with no confirmation", async () => {
    const request = makeRequest((path, init) =>
      path === `/v1/instance/members/${cy.id}` && init?.method === "PATCH"
        ? { status: 200, body: { member: { ...cy, disabled: false } } }
        : undefined,
    );
    render(<MembersSection request={request} caller={ownerSession} />);
    await waitFor(() => expect(row(cy.id)).toBeTruthy());
    fireEvent.click(within(row(cy.id)).getByRole("button", { name: "Enable" }));
    await waitFor(() => expect(within(row(cy.id)).queryByText("Disabled")).toBeNull());
    const patches = calls(request, "PATCH", `/v1/instance/members/${cy.id}`);
    expect(JSON.parse(patches[0]![1]!.body!)).toEqual({ disabled: false });
  });

  it("a list failure shows the server text and Try again refetches", async () => {
    let fail = true;
    const request = makeRequest((path, init) =>
      path === "/v1/instance/members" && (init?.method ?? "GET") === "GET" && fail
        ? { status: 500, body: { code: "server_error", message: "The server failed." } }
        : undefined,
    );
    render(<MembersSection request={request} caller={ownerSession} />);
    await waitFor(() => expect(screen.getByText("The server failed.")).toBeTruthy());
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(row(bob.id)).toBeTruthy());
    expect(calls(request, "GET", "/v1/instance/members")).toHaveLength(2);
  });

  it("invite shows the url once, with a Copy button, and lists it as pending", async () => {
    const url = "http://localhost:7300/invite/secret-abc";
    const created = invite("i-new", { email: "new@example.com", role: "commenter" });
    const request = makeRequest((path, init) =>
      path === "/v1/instance/invites" && init?.method === "POST" ? { status: 201, body: { invite: created, url } } : undefined,
    );
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });

    render(<MembersSection request={request} caller={ownerSession} />);
    await waitFor(() => expect(screen.getByText("No pending invites.")).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Email (optional)"), { target: { value: " new@example.com " } });
    fireEvent.change(screen.getByLabelText("Role"), { target: { value: "commenter" } });
    fireEvent.click(screen.getByRole("button", { name: "Create invite link" }));

    const link = (await screen.findByLabelText("Invite link")) as HTMLInputElement;
    expect(link.value).toBe(url);
    expect(link.readOnly).toBe(true);
    expect(screen.getByText("This link is shown once. Send it to the person you're inviting.")).toBeTruthy();
    expect(JSON.parse(calls(request, "POST", "/v1/instance/invites")[0]![1]!.body!)).toEqual({
      email: "new@example.com",
      role: "commenter",
    });

    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(url));
    expect(screen.getByRole("button", { name: "Copied" })).toBeTruthy();

    // Listed as pending, but the url appears only in the one-time field.
    const pending = document.querySelector('[data-dm-invite-row="i-new"]') as HTMLElement;
    expect(within(pending).getByText("new@example.com")).toBeTruthy();
    expect(screen.getAllByDisplayValue(url)).toHaveLength(1);
    expect(document.body.textContent ?? "").not.toContain(url);
  });

  it("Copy falls back to selecting the text when the clipboard is missing", async () => {
    const url = "http://localhost:7300/invite/x";
    const request = makeRequest((path, init) =>
      path === "/v1/instance/invites" && init?.method === "POST" ? { status: 201, body: { invite: invite("i2"), url } } : undefined,
    );
    render(<MembersSection request={request} caller={ownerSession} />);
    fireEvent.click(await screen.findByRole("button", { name: "Create invite link" }));
    const link = (await screen.findByLabelText("Invite link")) as HTMLInputElement;
    const select = vi.spyOn(link, "select");
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await waitFor(() => expect(select).toHaveBeenCalled());
    expect(screen.queryByRole("button", { name: "Copied" })).toBeNull();
  });

  it("a refused invite shows the server's words", async () => {
    const detail = "Invites need the builtin auth provider; this server signs nobody in.";
    const request = makeRequest((path, init) =>
      path === "/v1/instance/invites" && init?.method === "POST"
        ? { status: 409, body: { code: "feature_unavailable", message: "Unavailable.", detail } }
        : undefined,
    );
    render(<MembersSection request={request} caller={ownerSession} />);
    fireEvent.click(await screen.findByRole("button", { name: "Create invite link" }));
    expect(await screen.findByText(detail)).toBeTruthy();
    expect(screen.queryByLabelText("Invite link")).toBeNull();
  });

  it("pending invites drop accepted, revoked and expired ones; Revoke DELETEs and removes the row", async () => {
    const request = makeRequest((path, init) => {
      if (path === "/v1/instance/invites" && (init?.method ?? "GET") === "GET")
        return {
          status: 200,
          body: {
            invites: [
              invite("live", { email: "live@example.com" }),
              invite("open"),
              invite("accepted", { acceptedAt: 5, acceptedBy: bob.id }),
              invite("revoked", { revokedAt: 5 }),
              invite("expired", { expiresAt: Date.now() - DAY }),
            ],
          },
        };
      if (path === "/v1/instance/invites/live" && init?.method === "DELETE") return { status: 200, body: { ok: true } };
      return undefined;
    });
    render(<MembersSection request={request} caller={ownerSession} />);
    await waitFor(() => expect(document.querySelector('[data-dm-invite-row="live"]')).toBeTruthy());
    const ids = Array.from(document.querySelectorAll("[data-dm-invite-row]")).map((el) => el.getAttribute("data-dm-invite-row"));
    expect(ids.sort()).toEqual(["live", "open"]);
    const open = document.querySelector('[data-dm-invite-row="open"]') as HTMLElement;
    expect(within(open).getByText("Anyone with the link")).toBeTruthy();
    expect(within(open).getByText("Editor")).toBeTruthy();
    expect(within(open).getByText(/^Expires /)).toBeTruthy();

    const live = document.querySelector('[data-dm-invite-row="live"]') as HTMLElement;
    fireEvent.click(within(live).getByRole("button", { name: "Revoke" }));
    await waitFor(() => expect(document.querySelector('[data-dm-invite-row="live"]')).toBeNull());
    expect(calls(request, "DELETE", "/v1/instance/invites/live")).toHaveLength(1);
  });

  it("commenter: same list, no controls, no invite form and no invites fetch", async () => {
    const request = makeRequest(() => undefined);
    const caller: InstanceCaller = { status: "ready", memberId: bob.id, role: "commenter", displayName: "Bob", authMode: "session" };
    render(<MembersSection request={request} caller={caller} />);
    await waitFor(() => expect(row(me.id)).toBeTruthy());
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.queryByRole("button", { name: "Disable" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Enable" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Create invite link" })).toBeNull();
    expect(within(row(bob.id)).getByText("You")).toBeTruthy();
    expect(within(row(me.id)).getByText("Owner")).toBeTruthy();
    expect(calls(request, "GET", "/v1/instance/invites")).toHaveLength(0);
  });

  it("unknown caller (fail closed): no controls", async () => {
    const request = makeRequest(() => undefined);
    render(<MembersSection request={request} caller={{ status: "unknown", authMode: "session" }} />);
    await waitFor(() => expect(row(me.id)).toBeTruthy());
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.queryByRole("button", { name: "Create invite link" })).toBeNull();
  });

  it("none mode: shows the no-sign-in line, keeps owner row controls, and has no invite form", async () => {
    const request = makeRequest(() => undefined);
    const caller: InstanceCaller = { status: "ready", memberId: me.id, role: "owner", displayName: me.displayName, authMode: "none" };
    render(<MembersSection request={request} caller={caller} />);
    await waitFor(() => expect(row(me.id)).toBeTruthy());
    expect(screen.getByText(/This server has no sign-in: anyone who can open it is the local owner\./)).toBeTruthy();
    expect(screen.getByText("auth.provider: builtin")).toBeTruthy();
    expect(screen.getByText("draftmesh.config.yml")).toBeTruthy();
    expect(screen.queryByText(/People who can sign in/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Create invite link" })).toBeNull();
    expect(calls(request, "GET", "/v1/instance/invites")).toHaveLength(0);
  });
});

describe("MembersSection: requests to join", () => {
  const ada = { id: "r-ada", code: "K7QF-3MXD", email: "ada@example.com", emailVerified: false, displayName: "Ada", createdAt: 5 };
  const path = "/v1/instance/registrations";
  const requestRow = (id: string) => document.querySelector(`[data-dm-request-row="${id}"]`) as HTMLElement;
  const block = () => document.querySelector("[data-dm-settings-requests]");
  const withRequests = (body: unknown, decide?: Handler) =>
    makeRequest((p, init) => (p === path ? { status: 200, body } : p.startsWith(`${path}/`) ? decide?.(p, init) : undefined));

  it("is hidden when the server takes none and none are waiting, and says so when it does", async () => {
    const off = withRequests({ enabled: false, registrations: [] });
    render(<MembersSection request={off} caller={ownerSession} />);
    await waitFor(() => expect(screen.getByText("No pending invites.")).toBeTruthy());
    expect(block()).toBeNull();
    cleanup();
    render(<MembersSection request={withRequests({ enabled: true, registrations: [] })} caller={ownerSession} />);
    await waitFor(() => expect(screen.getByText("No requests waiting.")).toBeTruthy());
  });

  it("approves with the picked role, drops the row and lists the new member", async () => {
    const request = withRequests({ enabled: true, registrations: [ada] }, () => ({
      status: 200,
      body: { member: { id: "m-ada", email: ada.email, displayName: "Ada", role: "editor", disabled: false, createdAt: 9 } },
    }));
    render(<MembersSection request={request} caller={ownerSession} />);
    await waitFor(() => expect(requestRow(ada.id)).toBeTruthy());
    expect(within(requestRow(ada.id)).getByText(/Email not verified/)).toBeTruthy();
    const role = within(requestRow(ada.id)).getByRole("combobox", { name: "Role for Ada, code K7QF-3MXD" }) as HTMLSelectElement;
    expect(role.value).toBe("commenter");
    expect(Array.from(role.options).map((o) => o.value)).toEqual(["commenter", "editor"]);
    fireEvent.change(role, { target: { value: "editor" } });
    fireEvent.click(screen.getByRole("button", { name: "Approve Ada, code K7QF-3MXD" }));
    await waitFor(() => expect(row("m-ada")).toBeTruthy());
    expect(requestRow(ada.id)).toBeNull();
    const [sent] = calls(request, "POST", `${path}/${ada.id}`);
    expect(JSON.parse(sent![1]!.body as string)).toEqual({ role: "editor" });
  });

  it("declines, and keeps the row with the server's words when refused", async () => {
    let refuse = true;
    const request = withRequests({ enabled: false, registrations: [{ ...ada, emailVerified: true }] }, () =>
      refuse ? { status: 500, body: { code: "server_error", message: "Boom." } } : { status: 200, body: { ok: true } },
    );
    render(<MembersSection request={request} caller={ownerSession} />);
    await waitFor(() => expect(requestRow(ada.id)).toBeTruthy());
    expect(within(requestRow(ada.id)).queryByText(/Email not verified/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Decline Ada, code K7QF-3MXD" }));
    await waitFor(() => expect(within(requestRow(ada.id)).getByRole("alert")).toBeTruthy());
    refuse = false;
    fireEvent.click(screen.getByRole("button", { name: "Decline Ada, code K7QF-3MXD" }));
    await waitFor(() => expect(block()).toBeNull());
    expect(calls(request, "DELETE", `${path}/${ada.id}`)).toHaveLength(2);
  });

  it("a request another owner already decided goes away, with a notice and a fresh members list", async () => {
    const request = withRequests({ enabled: false, registrations: [ada] }, () => ({ status: 404, body: { code: "not_found", message: "Not found." } }));
    render(<MembersSection request={request} caller={ownerSession} />);
    await waitFor(() => expect(requestRow(ada.id)).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Approve Ada, code K7QF-3MXD" }));
    await waitFor(() => expect(screen.getByText(/The request with code K7QF-3MXD is gone/)).toBeTruthy());
    expect(requestRow(ada.id)).toBeNull();
    expect(calls(request, "GET", "/v1/instance/members")).toHaveLength(2);
  });

  it("approving one of two requests for an email removes both", async () => {
    const other = { ...ada, id: "r-2", code: "AAAA-BBBB" };
    const request = withRequests({ enabled: true, registrations: [ada, other] }, () => ({ status: 200, body: { member: { ...bob, id: "m-ada" } } }));
    render(<MembersSection request={request} caller={ownerSession} />);
    await waitFor(() => expect(requestRow("r-2")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Approve Ada, code AAAA-BBBB" }));
    await waitFor(() => expect(screen.getByText("No requests waiting.")).toBeTruthy());
  });

  it("two approvals in flight at once both land in the members list", async () => {
    const bea = { ...ada, id: "r-bea", code: "BBBB-CCCC", email: "bea@example.com", displayName: "Bea" };
    const base = withRequests({ enabled: true, registrations: [ada, bea] }, (path) => ({
      status: 200,
      body: { member: { ...bob, id: path.endsWith("r-bea") ? "m-bea" : "m-ada" } },
    }));
    const release: (() => void)[] = [];
    const request: typeof base = vi.fn(async (path, init) => {
      if (init?.method === "POST") await new Promise<void>((r) => release.push(r));
      return base(path, init);
    });
    render(<MembersSection request={request} caller={ownerSession} />);
    await waitFor(() => expect(requestRow("r-bea")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Approve Ada, code K7QF-3MXD" }));
    fireEvent.click(screen.getByRole("button", { name: "Approve Bea, code BBBB-CCCC" }));
    await waitFor(() => expect(release).toHaveLength(2));
    const member = (id: string) => document.querySelector(`[data-dm-member-row="${id}"]`);
    release[0]!();
    await waitFor(() => expect(member("m-ada")).toBeTruthy());
    release[1]!();
    await waitFor(() => expect(member("m-bea")).toBeTruthy());
    expect(member("m-ada")).toBeTruthy();
  });

  it("a commenter never fetches requests", async () => {
    const request = withRequests({ enabled: true, registrations: [ada] });
    render(<MembersSection request={request} caller={{ ...ownerSession, memberId: bob.id, role: "commenter" } as InstanceCaller} />);
    await waitFor(() => expect(row(me.id)).toBeTruthy());
    expect(calls(request, "GET", path)).toHaveLength(0);
  });
});

describe("MembersSection: directory sync", () => {
  const path = "/v1/instance/directory";
  const off = { available: true, enabled: false, url: "https://docs.example.com/scim/v2", joinRole: "commenter", lastUsedAt: null, people: 0 };
  const on = { ...off, enabled: true };
  const block = () => document.querySelector("[data-dm-settings-directory]") as HTMLElement;
  const withDirectory = (directory: unknown, change?: Handler) =>
    makeRequest((p, init) =>
      p !== path ? undefined : (init?.method ?? "GET") === "GET" ? { status: 200, body: { directory } } : change?.(p, init),
    );

  it("is hidden where sign-in has no use for it, and never asked for by a commenter", async () => {
    const request = withDirectory({ available: false });
    render(<MembersSection request={request} caller={ownerSession} />);
    await waitFor(() => expect(screen.getByText("No pending invites.")).toBeTruthy());
    expect(block()).toBeNull();
    cleanup();
    const other = withDirectory(off);
    render(<MembersSection request={other} caller={{ ...ownerSession, role: "commenter" } as InstanceCaller} />);
    await waitFor(() => expect(row(me.id)).toBeTruthy());
    expect(calls(other, "GET", path)).toHaveLength(0);
  });

  it("turns on and shows the address and the token once", async () => {
    const request = withDirectory(off, () => ({ status: 201, body: { directory: on, token: "dm_scim_example" } }));
    render(<MembersSection request={request} caller={ownerSession} />);
    await waitFor(() => expect(block()).toBeTruthy());
    fireEvent.click(within(block()).getByRole("button", { name: "Turn on directory sync" }));
    await waitFor(() => expect((within(block()).getByRole("textbox", { name: "Token" }) as HTMLInputElement).value).toBe("dm_scim_example"));
    expect((within(block()).getByRole("textbox", { name: "Address" }) as HTMLInputElement).value).toBe(on.url);
    expect(within(block()).getByText("Your directory has not connected yet.")).toBeTruthy();
  });

  it("changes the role, and asks before replacing the token or turning off", async () => {
    const request = withDirectory({ ...on, lastUsedAt: 1_800_000_000_000, people: 1 }, (_p, init) =>
      init?.method === "PATCH" ? { status: 200, body: { directory: { ...on, joinRole: "editor" } } }
        : init?.method === "POST" ? { status: 201, body: { directory: on, token: "dm_scim_next" } }
          : { status: 200, body: { directory: off } },
    );
    render(<MembersSection request={request} caller={ownerSession} />);
    await waitFor(() => expect(block()).toBeTruthy());
    expect(within(block()).getByText(/^1 person from your directory/)).toBeTruthy();
    const role = () => within(block()).getByRole("combobox") as HTMLSelectElement;
    fireEvent.change(role(), { target: { value: "editor" } });
    await waitFor(() => expect(role().value).toBe("editor"));
    expect(JSON.parse(calls(request, "PATCH", path)[0]![1]!.body!)).toEqual({ role: "editor" });

    fireEvent.click(within(block()).getByRole("button", { name: "Replace token" }));
    expect(calls(request, "POST", path)).toHaveLength(0);
    fireEvent.click(within(block()).getByRole("button", { name: "Yes, replace" }));
    await waitFor(() => expect((within(block()).getByRole("textbox", { name: "Token" }) as HTMLInputElement).value).toBe("dm_scim_next"));

    fireEvent.click(within(block()).getByRole("button", { name: "Turn off" }));
    expect(within(block()).getByText(/Everyone keeps the access they have now/)).toBeTruthy();
    expect(calls(request, "DELETE", path)).toHaveLength(0);
    fireEvent.click(within(block()).getByRole("button", { name: "Yes, turn off" }));
    await waitFor(() => expect(within(block()).getByRole("button", { name: "Turn on directory sync" })).toBeTruthy());
    expect(within(block()).queryByRole("textbox")).toBeNull();
  });

  it("shows the server's words when a change is refused", async () => {
    const request = withDirectory(off, () => ({ status: 403, body: { code: "forbidden", message: "No.", detail: "Sign in first." } }));
    render(<MembersSection request={request} caller={ownerSession} />);
    await waitFor(() => expect(block()).toBeTruthy());
    fireEvent.click(within(block()).getByRole("button", { name: "Turn on directory sync" }));
    await waitFor(() => expect(within(block()).getByRole("alert").textContent).toContain("Sign in first."));
  });
});
