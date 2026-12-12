// Phase 3 (p3-interfaces §10, A15/A16): every OSS workspace row carries the non-secret `storage` fact
// from `OssDocAccessOptions.storageFact`; a throwing fact omits the field and never fails the list.

import { describe, expect, it } from "vitest";
import { ulid } from "ulid";
import type { WorkspaceStorageFact } from "@draftmesh/contracts";
import { createMemoryVersionStore } from "@draftmesh/store-memory";
import type { DocAccessContext } from "@draftmesh/engine/docs/doc-store";
import type { MemberRecord, MetaStore, NewWorkspace, WorkspaceRecord } from "@draftmesh/platform/meta/meta-store";
import { createOssDocAccess } from "@draftmesh/server/docs/doc-access";
import type { OssDocAccessOptions } from "@draftmesh/server/docs/doc-access-types";
import { newMemberId } from "@draftmesh/server/oss/identity";
import { roleDefaultEvaluator } from "./policy-test-evaluator.js";

const INSTALL = "01INSTALLINSTALLINSTALLINS";

function setup(storageFact?: OssDocAccessOptions["storageFact"]) {
  const owner: MemberRecord = {
    id: newMemberId(),
    email: "owner@example.test",
    displayName: "owner",
    role: "owner",
    passwordHash: null,
    externalSubject: null,
    createdAt: 1,
    disabledAt: null,
  };
  const rows: WorkspaceRecord[] = [];
  const create = (input: NewWorkspace): WorkspaceRecord => {
    const row: WorkspaceRecord = {
      id: ulid(),
      name: input.name.trim(),
      store: input.store,
      source: input.source,
      createdBy: input.createdBy,
      createdAt: rows.length + 1,
    };
    rows.push(row);
    return { ...row };
  };
  const meta = {
    kind: "sqlite",
    durable: false,
    install: { id: async () => INSTALL },
    members: { get: async (id: string) => (id === owner.id ? { ...owner } : null), list: async () => [{ ...owner }] },
    agents: { get: async () => null, list: async () => [] },
    workspaces: {
      get: async (id: string) => rows.find((w) => w.id === id) ?? null,
      getByName: async (name: string) => rows.find((w) => w.name.toLowerCase() === name.toLowerCase()) ?? null,
      list: async () => rows.map((w) => ({ ...w })),
      create: async (input: NewWorkspace) => create(input),
    },
  } as unknown as MetaStore;
  const versions = createMemoryVersionStore();
  const access = createOssDocAccess({
    meta,
    installId: INSTALL,
    openBackend: async (row) => versions.backendFor("oss", row.id),
    describeStore: () => "a store",
    ...(storageFact !== undefined ? { storageFact } : {}),
    defaultStore: "file:./.draftmesh/workspaces/{id}",
    maxDocumentBytes: 1_000_000,
    policy: roleDefaultEvaluator(),
  });
  const ctx: DocAccessContext = {
    principalId: owner.id,
    organizationId: INSTALL,
    callerEmail: owner.email,
    callerDisplay: owner.displayName,
  };
  return { access, ctx, addRow: (name: string, store: string) => create({ name, store, source: "config", createdBy: null }) };
}

const FILE_FACT: WorkspaceStorageFact = { kind: "file", durable: true, label: 'local folder "notes"' };
const TEMP_FACT: WorkspaceStorageFact = { kind: "temp", durable: false, label: "temporary memory store" };
const fact = (store: string): WorkspaceStorageFact => (store.startsWith("temp:") ? TEMP_FACT : FILE_FACT);

describe("doc-access storage fact", () => {
  it("directory rows carry the storage fact for their own store", async () => {
    const seen: string[] = [];
    const h = setup((s) => {
      seen.push(s);
      return fact(s);
    });
    h.addRow("Disk", "file:.");
    h.addRow("Scratch", "temp:");
    const result = await h.access.directory(h.ctx);
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    const byName = Object.fromEntries(result.value.map((r) => [r.path, r]));
    expect(byName["Disk"]!.storage).toStrictEqual(FILE_FACT);
    expect(byName["Scratch"]!.storage).toStrictEqual(TEMP_FACT);
    expect([...seen].sort()).toStrictEqual(["file:.", "temp:"]);
  });

  it("a throwing storageFact omits the field on that row and the list still answers", async () => {
    const h = setup((s) => {
      if (s === "file:./broken") throw new Error("boom");
      return fact(s);
    });
    h.addRow("Broken", "file:./broken");
    h.addRow("Fine", "temp:");
    const result = await h.access.directory(h.ctx);
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    const byName = Object.fromEntries(result.value.map((r) => [r.path, r]));
    expect("storage" in byName["Broken"]!).toBe(false);
    expect(byName["Broken"]!.writesNotice).not.toBe("");
    expect(byName["Fine"]!.storage).toStrictEqual(TEMP_FACT);
  });

  it("a null storageFact omits the field", async () => {
    const h = setup(() => null);
    h.addRow("Disk", "file:.");
    const result = await h.access.directory(h.ctx);
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    expect("storage" in result.value[0]!).toBe(false);
  });

  it("createWorkspace's row carries the fact of the default store", async () => {
    const seen: string[] = [];
    const h = setup((s) => {
      seen.push(s);
      return { kind: "file", durable: true, label: 'managed folder inside "notes"' };
    });
    const result = await h.access.createWorkspace(h.ctx, { name: "Second" });
    if (!result.ok) throw new Error(JSON.stringify(result.error));
    expect(result.value.storage).toStrictEqual({ kind: "file", durable: true, label: 'managed folder inside "notes"' });
    expect(seen).toStrictEqual(["file:./.draftmesh/workspaces/{id}"]);
  });

  it("without the option rows keep the Phase 2 shape (no storage key)", async () => {
    const h = setup();
    h.addRow("Disk", "file:.");
    const listed = await h.access.directory(h.ctx);
    if (!listed.ok) throw new Error(JSON.stringify(listed.error));
    expect("storage" in listed.value[0]!).toBe(false);
    const created = await h.access.createWorkspace(h.ctx, { name: "Second" });
    if (!created.ok) throw new Error(JSON.stringify(created.error));
    expect("storage" in created.value).toBe(false);
  });
});
