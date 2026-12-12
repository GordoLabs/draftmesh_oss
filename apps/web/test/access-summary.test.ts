// @vitest-environment node
//
// Issue #1185: the header's access pill says what the reader CAN do here and
// where that access came from. Pure functions — the label matrix and every
// source-line copy.

import { describe, expect, it } from "vitest";
import type { Capability } from "@draftmesh/contracts";
import {
  accessPillLabel,
  accessSourceLine,
  parseAccessSource,
  type AccessSource,
} from "../src/workspaces/access-summary";

function getter(headers: Record<string, string>): (h: string) => string | null {
  return (h) => headers[h] ?? null;
}

describe("accessPillLabel", () => {
  const base = { docSupportsMarkers: true, suggestOffered: false, roleAdmitted: false };

  it("a comment grantee on a markdown doc can comment — never 'Read only' (#1185)", () => {
    expect(accessPillLabel({ ...base, capability: "comment" })).toBe("Can comment");
  });

  it("a view grantee is read only", () => {
    expect(accessPillLabel({ ...base, capability: "view" })).toBe("Read only");
  });

  it("a null ceiling that reaches the pill is read only", () => {
    expect(accessPillLabel({ ...base, capability: null })).toBe("Read only");
  });

  it("suggest needs both the rung and a Suggest mode for the format", () => {
    expect(accessPillLabel({ ...base, capability: "suggest", suggestOffered: true })).toBe("Can suggest");
    expect(accessPillLabel({ ...base, capability: "edit", suggestOffered: true })).toBe("Can suggest");
    // No Suggest mode (an HTML/JSON doc): the rung still reaches comments.
    expect(accessPillLabel({ ...base, capability: "suggest", suggestOffered: false })).toBe("Can comment");
    expect(accessPillLabel({ ...base, capability: "comment", suggestOffered: true })).toBe("Can comment");
  });

  it("a format without markers cannot be commented on", () => {
    for (const capability of ["view", "comment", "suggest", "edit"] as Capability[]) {
      expect(accessPillLabel({ capability, docSupportsMarkers: false, suggestOffered: false, roleAdmitted: false })).toBe(
        "Read only"
      );
    }
  });

  it("a role-admitted read (the auditor) is read only whatever the rung", () => {
    expect(accessPillLabel({ ...base, capability: "comment", roleAdmitted: true })).toBe("Read only");
    expect(accessPillLabel({ ...base, capability: "view", roleAdmitted: true })).toBe("Read only");
  });
});

describe("accessSourceLine", () => {
  const line = (source: AccessSource | null, capability: Capability | null = "comment", reviewerSeat = false): string =>
    accessSourceLine({ capability, source, reviewerSeat });

  it("names the group behind a workspace-wide grant — the issue's exact string", () => {
    expect(line({ kind: "workspace", group: { name: "W-7 team" } })).toBe("via group W-7 team · workspace-wide Comment");
  });

  it("a direct workspace-wide grant", () => {
    expect(line({ kind: "workspace", group: null })).toBe("Granted to you directly · workspace-wide Comment");
  });

  it("a group grant on this document", () => {
    expect(line({ kind: "document", group: { name: "W-7 team" } })).toBe("via group W-7 team · this document · Comment");
  });

  it("a direct grant on this document", () => {
    expect(line({ kind: "document", group: null })).toBe("Granted to you directly · this document · Comment");
  });

  it("a group whose name the host could not say", () => {
    expect(line({ kind: "workspace", group: { name: null } })).toBe("via a group · workspace-wide Comment");
    expect(line({ kind: "document", group: { name: null } })).toBe("via a group · this document · Comment");
  });

  it("derived membership", () => {
    expect(line({ kind: "member" }, "view")).toBe(
      "You can read this because you have access to something else in this workspace"
    );
  });

  it("the auditor role", () => {
    expect(line({ kind: "auditor" }, "view")).toBe("Auditor role · read everything, change nothing");
  });

  it("no source header", () => {
    expect(line(null)).toBe("Access granted by the owner or an admin · Comment");
  });

  it("uses the shared rung words", () => {
    expect(line({ kind: "document", group: null }, "view")).toBe("Granted to you directly · this document · View");
    expect(line({ kind: "document", group: null }, "suggest")).toBe("Granted to you directly · this document · Suggest");
    expect(line({ kind: "document", group: null }, "edit")).toBe("Granted to you directly · this document · Edit");
  });

  it("a Reviewer seat says so", () => {
    expect(line({ kind: "workspace", group: { name: "W-7 team" } }, "suggest", true)).toBe(
      "via group W-7 team · workspace-wide Suggest · Reviewer seat"
    );
  });
});

describe("parseAccessSource", () => {
  it("parses every token", () => {
    expect(parseAccessSource(getter({ "x-dm-access-source": "document" }))).toEqual({ kind: "document", group: null });
    expect(parseAccessSource(getter({ "x-dm-access-source": "workspace" }))).toEqual({ kind: "workspace", group: null });
    expect(
      parseAccessSource(getter({ "x-dm-access-source": "document-group", "x-dm-access-group": "Design%20crit" }))
    ).toEqual({ kind: "document", group: { name: "Design crit" } });
    expect(
      parseAccessSource(getter({ "x-dm-access-source": "workspace-group", "x-dm-access-group": "W-7%20team" }))
    ).toEqual({ kind: "workspace", group: { name: "W-7 team" } });
    expect(parseAccessSource(getter({ "x-dm-access-source": "member" }))).toEqual({ kind: "member" });
    expect(parseAccessSource(getter({ "x-dm-access-source": "auditor" }))).toEqual({ kind: "auditor" });
  });

  it("an absent or unknown token is null", () => {
    expect(parseAccessSource(getter({}))).toBeNull();
    expect(parseAccessSource(getter({ "x-dm-access-source": "owner" }))).toBeNull();
    expect(parseAccessSource(getter({ "x-dm-access-source": "" }))).toBeNull();
  });

  it("decodes a non-Latin-1 group name", () => {
    expect(
      parseAccessSource(
        getter({ "x-dm-access-source": "workspace-group", "x-dm-access-group": encodeURIComponent("Équipe 七") })
      )
    ).toEqual({ kind: "workspace", group: { name: "Équipe 七" } });
  });

  it("a missing, blank or badly encoded name keeps the group without a name", () => {
    expect(parseAccessSource(getter({ "x-dm-access-source": "workspace-group" }))).toEqual({
      kind: "workspace",
      group: { name: null },
    });
    expect(
      parseAccessSource(getter({ "x-dm-access-source": "workspace-group", "x-dm-access-group": "%20%20" }))
    ).toEqual({ kind: "workspace", group: { name: null } });
    expect(
      parseAccessSource(getter({ "x-dm-access-source": "document-group", "x-dm-access-group": "bad%E0%A4%A" }))
    ).toEqual({ kind: "document", group: { name: null } });
  });

  it("trims and caps a long name at 100 characters", () => {
    const long = "x".repeat(150);
    const parsed = parseAccessSource(
      getter({ "x-dm-access-source": "workspace-group", "x-dm-access-group": `%20${long}%20` })
    );
    expect(parsed).toEqual({ kind: "workspace", group: { name: "x".repeat(100) } });
  });
});
