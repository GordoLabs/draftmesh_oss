// Phase 2 doc-access: OSS workspace rows and the workspace-name rule (p2-interfaces §5.4).

import { describe, expect, it } from "vitest";
import type { WorkspaceRecord } from "@draftmesh/platform/meta/meta-store";
import {
  MAX_WORKSPACE_NAME_LENGTH,
  ossWorkspaceSummary,
  ossWritesNotice,
  validateWorkspaceName,
} from "@draftmesh/server/docs/oss-workspace-rows";

const ROW: WorkspaceRecord = {
  id: "01JWORKSPACEWORKSPACEWORKS",
  name: "Team notes",
  store: "temp:",
  source: "created",
  createdBy: "01OWNEROWNEROWNEROWNEROWNE",
  createdAt: 1_700_000_000_000,
};
const LABEL = "temporary memory store; nothing survives a restart";
const NOTICE =
  "Saved by this DraftMesh server (temporary memory store; nothing survives a restart). " +
  "DraftMesh writes only the document versions and annotations you save.";

const base = {
  ws: ROW.id,
  path: "Team notes",
  state: "synced",
  syncEnabled: true,
  availability: "available",
  preexistingGitDetected: false,
  writesNotice: NOTICE,
  kind: null,
  agentMemoryPolicy: null,
};

describe("ossWorkspaceSummary", () => {
  it("answers the exact row for every role", () => {
    const owner = { ...base, access: "owner" };
    const shared = (workspaceCapability: string) => ({ ...base, access: "shared", via: "role", workspaceCapability });
    expect(ossWorkspaceSummary(ROW, "owner", null, LABEL, true)).toStrictEqual(owner);
    expect(ossWorkspaceSummary(ROW, "editor", null, LABEL, true)).toStrictEqual(owner);
    expect(ossWorkspaceSummary(ROW, "collaborator", null, LABEL, true)).toStrictEqual(owner);
    expect(ossWorkspaceSummary(ROW, "commenter", null, LABEL, true)).toStrictEqual(shared("comment"));
    expect(ossWorkspaceSummary(ROW, "reviewer", null, LABEL, true)).toStrictEqual(shared("suggest"));
    expect(ossWorkspaceSummary(ROW, "reader", null, LABEL, true)).toStrictEqual(shared("view"));
  });

  it("carries the kind and the availability it is given", () => {
    const row = ossWorkspaceSummary(ROW, "owner", "memory", LABEL, false);
    expect(row.kind).toBe("memory");
    expect(row.availability).toBe("unavailable");
  });

  it("carries `storage` only when given a non-null fact; writesNotice unchanged (Phase 3)", () => {
    const fact = { kind: "file" as const, durable: true, label: 'local folder "notes"' };
    const withFact = ossWorkspaceSummary(ROW, "owner", null, LABEL, true, fact);
    expect(withFact).toStrictEqual({ ...base, access: "owner", storage: fact });
    expect(withFact.writesNotice).toBe(NOTICE);
    const shared = ossWorkspaceSummary(ROW, "reader", null, LABEL, true, { kind: "temp", durable: false, label: "temporary memory store" });
    expect(shared.storage).toStrictEqual({ kind: "temp", durable: false, label: "temporary memory store" });
    for (const absent of [undefined, null]) {
      const row = ossWorkspaceSummary(ROW, "owner", null, LABEL, true, absent);
      expect("storage" in row).toBe(false);
      expect(row.writesNotice).toBe(NOTICE);
    }
  });

  it("an owner-access row has no via or workspaceCapability key at all", () => {
    const row = ossWorkspaceSummary(ROW, "owner", null, LABEL, true);
    expect("via" in row).toBe(false);
    expect("workspaceCapability" in row).toBe(false);
  });
});

describe("ossWritesNotice", () => {
  it("names the store label in the fixed wording", () => {
    expect(ossWritesNotice(LABEL)).toBe(NOTICE);
  });

  it("is never empty, even for an empty label", () => {
    expect(ossWritesNotice("").length).toBeGreaterThan(0);
  });
});

describe("validateWorkspaceName", () => {
  const ok = (name: string) => ({ ok: true as const, name });
  const cases: Array<[unknown, { ok: true; name: string } | { ok: false }]> = [
    ["Notes", ok("Notes")],
    ["  Notes  ", ok("Notes")],
    ["a", ok("a")],
    ["x".repeat(MAX_WORKSPACE_NAME_LENGTH), ok("x".repeat(MAX_WORKSPACE_NAME_LENGTH))],
    [" " + "x".repeat(MAX_WORKSPACE_NAME_LENGTH) + " ", ok("x".repeat(MAX_WORKSPACE_NAME_LENGTH))],
    ["Q3 plan: draft (v2)", ok("Q3 plan: draft (v2)")],
    ["Café notes", ok("Café notes")],
    ["x".repeat(MAX_WORKSPACE_NAME_LENGTH + 1), { ok: false }],
    ["", { ok: false }],
    ["   ", { ok: false }],
    ["\t\n", { ok: false }],
    ["a/b", { ok: false }],
    ["/", { ok: false }],
    ["bad\u0000name", { ok: false }],
    ["bad\u0007name", { ok: false }],
    ["bad\nname", { ok: false }],
    ["bad\u007fname", { ok: false }],
    ["bad\u0085name", { ok: false }],
    [undefined, { ok: false }],
    [null, { ok: false }],
    [42, { ok: false }],
    [["Notes"], { ok: false }],
  ];

  it.each(cases)("validates %j", (raw, expected) => {
    const result = validateWorkspaceName(raw);
    if (expected.ok) {
      expect(result).toEqual(expected);
    } else {
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.detail.length).toBeGreaterThan(0);
    }
  });
});
