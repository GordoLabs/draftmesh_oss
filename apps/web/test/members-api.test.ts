import { describe, expect, it, vi } from "vitest";
import type { DaemonRequest } from "../src/connection/connection-store";
import {
  createInvite,
  isPendingInvite,
  listInvites,
  listMembers,
  revokeInvite,
  updateMember,
  type InviteJson,
} from "../src/settings/members-api";

type Init = Parameters<DaemonRequest>[1];

function stub(status: number, body: unknown) {
  return vi.fn(async (_path: string, _init?: Init) => new Response(JSON.stringify(body), { status }));
}

function sent(request: ReturnType<typeof stub>, call = 0): { path: string; init: Init; body: unknown } {
  const [path, init] = request.mock.calls[call]!;
  return { path, init, body: init?.body === undefined ? undefined : JSON.parse(init.body) };
}

const member = { id: "m1", email: "a@example.com", displayName: "Ada", role: "editor", disabled: false, createdAt: 10 };
const invite: InviteJson = {
  id: "i1",
  email: null,
  role: "commenter",
  createdBy: "m0",
  createdAt: 5,
  expiresAt: 1_000,
  acceptedAt: null,
  acceptedBy: null,
  revokedAt: null,
};

describe("members-api", () => {
  it("listMembers GETs the members route and parses rows, skipping malformed ones", async () => {
    const request = stub(200, { members: [member, { id: 3 }, { ...member, id: "m2", role: "auditor", email: null }] });
    const r = await listMembers(request);
    const { path, init } = sent(request);
    expect(path).toBe("/v1/instance/members");
    expect(init?.method ?? "GET").toBe("GET");
    expect(r).toEqual({
      ok: true,
      value: [member, { ...member, id: "m2", role: "auditor", email: null }],
    });
  });

  it("listMembers fails on a body with no members array", async () => {
    const r = await listMembers(stub(200, { nope: true }));
    expect(r.ok).toBe(false);
  });

  it("updateMember PATCHes only the sent keys to an encoded id", async () => {
    const request = stub(200, { member: { ...member, role: "owner" } });
    const r = await updateMember(request, "m/1 x", { role: "owner" });
    const { path, init, body } = sent(request);
    expect(path).toBe("/v1/instance/members/m%2F1%20x");
    expect(init?.method).toBe("PATCH");
    expect(init?.headers).toEqual({ "Content-Type": "application/json" });
    expect(body).toEqual({ role: "owner" });
    expect(r).toEqual({ ok: true, value: { ...member, role: "owner" } });

    const request2 = stub(200, { member: { ...member, disabled: true } });
    await updateMember(request2, "m1", { disabled: true });
    expect(sent(request2).body).toEqual({ disabled: true });
  });

  it("updateMember surfaces the server's refusal text", async () => {
    const detail = "That change would leave this server without an active owner: it is the last owner.";
    const r = await updateMember(stub(409, { code: "already_exists", message: "Exists.", detail }), "m1", { role: "editor" });
    expect(r).toEqual({ ok: false, status: 409, code: "already_exists", text: detail });
  });

  it("createInvite POSTs role and trimmed email, and parses the 201", async () => {
    const request = stub(201, { invite, url: "http://localhost:7300/invite/abc" });
    const r = await createInvite(request, { email: "  b@example.com ", role: "commenter" });
    const { path, init, body } = sent(request);
    expect(path).toBe("/v1/instance/invites");
    expect(init?.method).toBe("POST");
    expect(init?.headers).toEqual({ "Content-Type": "application/json" });
    expect(body).toEqual({ email: "b@example.com", role: "commenter" });
    expect(r).toEqual({ ok: true, value: { invite, url: "http://localhost:7300/invite/abc" } });
  });

  it("createInvite omits a blank email", async () => {
    for (const email of [undefined, "", "   "]) {
      const request = stub(201, { invite, url: "u" });
      await createInvite(request, email === undefined ? { role: "editor" } : { email, role: "editor" });
      const { body } = sent(request);
      expect(body).toEqual({ role: "editor" });
      expect(Object.keys(body as object)).not.toContain("email");
    }
  });

  it("createInvite rejects a 201 without a url", async () => {
    const r = await createInvite(stub(201, { invite }), { role: "editor" });
    expect(r).toMatchObject({ ok: false, text: "Create invite link failed: unexpected answer." });
  });

  it("listInvites GETs the invites route", async () => {
    const request = stub(200, { invites: [invite, { id: "bad" }] });
    const r = await listInvites(request);
    expect(sent(request).path).toBe("/v1/instance/invites");
    expect(r).toEqual({ ok: true, value: [invite] });
  });

  it("revokeInvite DELETEs an encoded id and parses ok:true", async () => {
    const request = stub(200, { ok: true });
    const r = await revokeInvite(request, "i/1");
    const { path, init } = sent(request);
    expect(path).toBe("/v1/instance/invites/i%2F1");
    expect(init?.method).toBe("DELETE");
    expect(init?.body).toBeUndefined();
    expect(r).toEqual({ ok: true, value: true });
  });

  it("isPendingInvite drops accepted, revoked and expired invites", () => {
    expect(isPendingInvite(invite, 999)).toBe(true);
    expect(isPendingInvite(invite, 1_000)).toBe(false);
    expect(isPendingInvite({ ...invite, acceptedAt: 1 }, 0)).toBe(false);
    expect(isPendingInvite({ ...invite, revokedAt: 1 }, 0)).toBe(false);
  });
});
