// Issue #1185 D2: the pure half of the access-source echo — which source an
// allow decision reports, and how it is encoded on the doc GET. No Postgres.

import { describe, expect, it, vi } from "vitest";
import {
  ACCESS_GROUP_NAME_MAX,
  accessSourceFor,
  accessSourceHeaders,
  resolveAccessSource,
} from "@draftmesh/server/docs/access-source";

describe("accessSourceFor", () => {
  it("a direct document grant", () => {
    expect(
      accessSourceFor({ via: "grant", grantSource: { scope: "document", groupId: null } })
    ).toEqual({ kind: "document", group: null });
  });

  it("a group document grant, with and without a found name", () => {
    expect(
      accessSourceFor({
        via: "grant",
        grantSource: { scope: "document", groupId: "01GROUP" },
        groupName: "Reviewers",
      })
    ).toEqual({ kind: "document", group: { name: "Reviewers" } });
    expect(
      accessSourceFor({ via: "grant", grantSource: { scope: "document", groupId: "01GROUP" } })
    ).toEqual({ kind: "document", group: { name: null } });
    expect(
      accessSourceFor({
        via: "grant",
        grantSource: { scope: "document", groupId: "01GROUP" },
        groupName: null,
      })
    ).toEqual({ kind: "document", group: { name: null } });
  });

  it("a direct '*' grant", () => {
    expect(
      accessSourceFor({ via: "grant", grantSource: { scope: "workspace", groupId: null } })
    ).toEqual({ kind: "workspace", group: null });
  });

  it("a group '*' grant", () => {
    expect(
      accessSourceFor({
        via: "grant",
        grantSource: { scope: "workspace", groupId: "01GROUP" },
        groupName: "W-7 team",
      })
    ).toEqual({ kind: "workspace", group: { name: "W-7 team" } });
  });

  it("a direct grant ignores a stray group name", () => {
    expect(
      accessSourceFor({
        via: "grant",
        grantSource: { scope: "workspace", groupId: null },
        groupName: "W-7 team",
      })
    ).toEqual({ kind: "workspace", group: null });
  });

  it("a grant allow without a source report (the agent workspace-grained read) reports nothing", () => {
    expect(accessSourceFor({ via: "grant" })).toBeUndefined();
  });

  it("membership and the auditor role name themselves", () => {
    expect(accessSourceFor({ via: "member" })).toEqual({ kind: "member" });
    expect(accessSourceFor({ via: "auditor" })).toEqual({ kind: "auditor" });
  });

  it("an owner and a task report nothing", () => {
    expect(accessSourceFor({ via: "owner" })).toBeUndefined();
    expect(accessSourceFor({ via: "task" })).toBeUndefined();
    expect(
      accessSourceFor({ via: "task", grantSource: { scope: "document", groupId: null } })
    ).toBeUndefined();
  });
});

describe("accessSourceHeaders", () => {
  it("every direct source sends its token and no group header", () => {
    expect(accessSourceHeaders({ kind: "document", group: null })).toEqual({
      "x-dm-access-source": "document",
    });
    expect(accessSourceHeaders({ kind: "workspace", group: null })).toEqual({
      "x-dm-access-source": "workspace",
    });
    expect(accessSourceHeaders({ kind: "member" })).toEqual({ "x-dm-access-source": "member" });
    expect(accessSourceHeaders({ kind: "auditor" })).toEqual({ "x-dm-access-source": "auditor" });
  });

  it("the W-7 team round-trip", () => {
    const headers = accessSourceHeaders({ kind: "workspace", group: { name: "W-7 team" } });
    expect(headers).toEqual({
      "x-dm-access-source": "workspace-group",
      "x-dm-access-group": "W-7%20team",
    });
    expect(decodeURIComponent(headers["x-dm-access-group"] ?? "")).toBe("W-7 team");
  });

  it("a document group grant uses the document-group token", () => {
    expect(accessSourceHeaders({ kind: "document", group: { name: "Reviewers" } })).toEqual({
      "x-dm-access-source": "document-group",
      "x-dm-access-group": "Reviewers",
    });
  });

  it("a non-Latin-1 name is encoded to header-safe ASCII and round-trips", () => {
    const headers = accessSourceHeaders({ kind: "workspace", group: { name: "Équipe 七" } });
    const encoded = headers["x-dm-access-group"] ?? "";
    expect(encoded).toMatch(/^[\x21-\x7e]+$/);
    expect(decodeURIComponent(encoded)).toBe("Équipe 七");
  });

  it("an unknown, empty, blank or control-character name sends the group source alone", () => {
    for (const name of [null, "", "   ", "bad\nname", "tab\tname", "nul\u0000", "del\u007f"]) {
      expect(accessSourceHeaders({ kind: "workspace", group: { name } })).toEqual({
        "x-dm-access-source": "workspace-group",
      });
    }
  });

  it("a long name is truncated to the cap before encoding, never splitting a surrogate pair", () => {
    const long = "a".repeat(ACCESS_GROUP_NAME_MAX + 50);
    const headers = accessSourceHeaders({ kind: "document", group: { name: long } });
    expect(decodeURIComponent(headers["x-dm-access-group"] ?? "")).toBe(
      "a".repeat(ACCESS_GROUP_NAME_MAX)
    );
    // 99 units, then a surrogate pair straddling the cap: the pair is dropped
    // whole rather than split.
    const straddle = "a".repeat(ACCESS_GROUP_NAME_MAX - 1) + "😀" + "b";
    const emojiHeaders = accessSourceHeaders({ kind: "document", group: { name: straddle } });
    expect(decodeURIComponent(emojiHeaders["x-dm-access-group"] ?? "")).toBe(
      "a".repeat(ACCESS_GROUP_NAME_MAX - 1)
    );
    const fits = "a".repeat(ACCESS_GROUP_NAME_MAX - 2) + "😀" + "b";
    const fitsHeaders = accessSourceHeaders({ kind: "document", group: { name: fits } });
    expect(decodeURIComponent(fitsHeaders["x-dm-access-group"] ?? "")).toBe(
      "a".repeat(ACCESS_GROUP_NAME_MAX - 2) + "😀"
    );
  });

  it("a stored lone surrogate drops the name rather than throwing", () => {
    expect(accessSourceHeaders({ kind: "workspace", group: { name: "x\ud800y" } })).toEqual({
      "x-dm-access-source": "workspace-group",
    });
  });

  it("no source sends no headers (owner, task, local daemon)", () => {
    expect(accessSourceHeaders(undefined)).toEqual({});
    expect(accessSourceHeaders(accessSourceFor({ via: "owner" }))).toEqual({});
    expect(accessSourceHeaders(accessSourceFor({ via: "task" }))).toEqual({});
  });
});

// D4: the resolver's half. The group NAME costs one query, so it is looked up
// only when the resolve opted in (`reportAccessSource`, set by the doc GET
// alone). The document-event authorizer — inside a transaction holding
// FOR SHARE locks — and every MCP/agent or other-route read resolve without
// the flag, so they must issue no lookup and still get the cheap source token.
describe("resolveAccessSource", () => {
  const groupWorkspace = { scope: "workspace" as const, groupId: "01GROUP" };

  it("a resolve without the opt-in (event authorizer, MCP, other routes) issues no group lookup", async () => {
    const lookupGroupName = vi.fn(async (_groupId: string): Promise<string | null> => "W-7 team");
    await expect(
      resolveAccessSource({ via: "grant", grantSource: groupWorkspace, report: false, lookupGroupName })
    ).resolves.toEqual({ kind: "workspace", group: { name: null } });
    expect(lookupGroupName).not.toHaveBeenCalled();
    expect(
      accessSourceHeaders(
        await resolveAccessSource({ via: "grant", grantSource: groupWorkspace, report: false, lookupGroupName })
      )
    ).toEqual({ "x-dm-access-source": "workspace-group" });
    expect(lookupGroupName).not.toHaveBeenCalled();
  });

  it("the doc GET's opted-in resolve looks the group up once and names it", async () => {
    const lookupGroupName = vi.fn(async (_groupId: string): Promise<string | null> => "W-7 team");
    const source = await resolveAccessSource({
      via: "grant",
      grantSource: groupWorkspace,
      report: true,
      lookupGroupName,
    });
    expect(lookupGroupName).toHaveBeenCalledTimes(1);
    expect(lookupGroupName).toHaveBeenCalledWith("01GROUP");
    expect(source).toEqual({ kind: "workspace", group: { name: "W-7 team" } });
    expect(accessSourceHeaders(source)).toEqual({
      "x-dm-access-source": "workspace-group",
      "x-dm-access-group": "W-7%20team",
    });
  });

  it("even opted in, a direct row, membership, the auditor, an owner or a task issues no lookup", async () => {
    const lookupGroupName = vi.fn(async (_groupId: string): Promise<string | null> => "never");
    await expect(
      resolveAccessSource({
        via: "grant",
        grantSource: { scope: "document", groupId: null },
        report: true,
        lookupGroupName,
      })
    ).resolves.toEqual({ kind: "document", group: null });
    await expect(resolveAccessSource({ via: "member", report: true, lookupGroupName })).resolves.toEqual({
      kind: "member",
    });
    await expect(resolveAccessSource({ via: "auditor", report: true, lookupGroupName })).resolves.toEqual({
      kind: "auditor",
    });
    await expect(resolveAccessSource({ via: "owner", report: true, lookupGroupName })).resolves.toBeUndefined();
    await expect(
      resolveAccessSource({ via: "task", grantSource: groupWorkspace, report: true, lookupGroupName })
    ).resolves.toBeUndefined();
    await expect(resolveAccessSource({ via: "grant", report: true, lookupGroupName })).resolves.toBeUndefined();
    expect(lookupGroupName).not.toHaveBeenCalled();
  });

  it("a failed lookup (null) sends the group source alone", async () => {
    const source = await resolveAccessSource({
      via: "grant",
      grantSource: { scope: "document", groupId: "01GROUP" },
      report: true,
      lookupGroupName: async () => null,
    });
    expect(accessSourceHeaders(source)).toEqual({ "x-dm-access-source": "document-group" });
  });
});
