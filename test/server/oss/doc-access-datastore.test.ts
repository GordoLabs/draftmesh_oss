// Named datastores in doc-access createWorkspace: the datastore id is resolved (only) after the
// create_workspace check; its ALREADY-DERIVED store is what the row gets; an unknown id is refused
// before any row exists; absent or "default" keeps defaultStore.

import { describe, expect, it } from "vitest";
import { ulid } from "ulid";
import { createMemoryVersionStore } from "@draftmesh/store-memory";
import type { DocAccessContext } from "@draftmesh/engine/docs/doc-store";
import type { MemberRecord, MetaStore, NewWorkspace, WorkspaceRecord } from "@draftmesh/platform/meta/meta-store";
import { createOssDocAccess } from "@draftmesh/server/docs/doc-access";
import { DATASTORE_GONE, type OssDocAccessOptions } from "@draftmesh/server/docs/doc-access-types";
import { newMemberId } from "@draftmesh/server/oss/identity";
import { roleDefaultEvaluator } from "./policy-test-evaluator.js";

const INSTALL = "01INSTALLINSTALLINSTALLINS";
const DEFAULT_STORE = "file:./.draftmesh/workspaces/{id}";

function member(role: MemberRecord["role"]): MemberRecord {
  return {
    id: newMemberId(),
    email: `${role}@example.test`,
    displayName: role,
    role,
    passwordHash: null,
    externalSubject: null,
    createdAt: 1,
    disabledAt: null,
  };
}

function setup(resolveDatastoreStore?: OssDocAccessOptions["resolveDatastoreStore"]) {
  const people = [member("owner"), member("editor"), member("commenter")];
  const rows: WorkspaceRecord[] = [];
  const meta = {
    kind: "sqlite",
    durable: false,
    install: { id: async () => INSTALL },
    members: {
      get: async (id: string) => people.find((m) => m.id === id) ?? null,
      list: async () => people.map((m) => ({ ...m })),
    },
    agents: { get: async () => null, list: async () => [] },
    workspaces: {
      get: async (id: string) => rows.find((w) => w.id === id) ?? null,
      getByName: async (name: string) => rows.find((w) => w.name.toLowerCase() === name.toLowerCase()) ?? null,
      list: async () => rows.map((w) => ({ ...w })),
      create: async (input: NewWorkspace) => {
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
      },
    },
  } as unknown as MetaStore;
  const versions = createMemoryVersionStore();
  const access = createOssDocAccess({
    meta,
    installId: INSTALL,
    openBackend: async (row) => versions.backendFor("oss", row.id),
    describeStore: () => "a store",
    defaultStore: DEFAULT_STORE,
    ...(resolveDatastoreStore !== undefined ? { resolveDatastoreStore } : {}),
    maxDocumentBytes: 1_000_000,
    policy: roleDefaultEvaluator(),
  });
  const ctxFor = (role: MemberRecord["role"]): DocAccessContext => {
    const m = people.find((p) => p.role === role)!;
    return { principalId: m.id, organizationId: INSTALL, callerEmail: m.email, callerDisplay: m.displayName };
  };
  return { access, rows, ctxFor };
}

describe("doc-access createWorkspace with a datastore", () => {
  it("stores the resolver's derived store on the new row", async () => {
    const asked: string[] = [];
    const { access, rows, ctxFor } = setup(async (id) => {
      asked.push(id);
      return id === "ds-1" ? "file:///srv/archive/.draftmesh/workspaces/{id}" : null;
    });
    const r = await access.createWorkspace(ctxFor("editor"), { name: "On archive", datastore: "ds-1" });
    expect(r.ok).toBe(true);
    expect(rows[0]!.store).toBe("file:///srv/archive/.draftmesh/workspaces/{id}");
    expect(asked).toEqual(["ds-1"]);
  });

  it("an unknown id is bad_request with the contract detail, and creates no row", async () => {
    const { access, rows, ctxFor } = setup(async () => null);
    const r = await access.createWorkspace(ctxFor("owner"), { name: "Nowhere", datastore: "ds-gone" });
    expect(r).toEqual({ ok: false, error: expect.objectContaining({ code: "bad_request", detail: DATASTORE_GONE }) });
    expect(rows).toEqual([]);
  });

  it("absent or \"default\" uses defaultStore and never asks the resolver", async () => {
    const asked: string[] = [];
    const { access, rows, ctxFor } = setup(async (id) => {
      asked.push(id);
      return "temp:";
    });
    expect((await access.createWorkspace(ctxFor("owner"), { name: "A" })).ok).toBe(true);
    expect((await access.createWorkspace(ctxFor("owner"), { name: "B", datastore: "default" })).ok).toBe(true);
    expect(rows.map((r) => r.store)).toEqual([DEFAULT_STORE, DEFAULT_STORE]);
    expect(asked).toEqual([]);
  });

  it("a caller without create_workspace is refused before the id is looked up", async () => {
    const asked: string[] = [];
    const { access, rows, ctxFor } = setup(async (id) => {
      asked.push(id);
      return "temp:";
    });
    const r = await access.createWorkspace(ctxFor("commenter"), { name: "Nope", datastore: "ds-1" });
    expect(r.ok).toBe(false);
    expect(asked).toEqual([]);
    expect(rows).toEqual([]);
  });

  it("a host without datastores refuses any id other than default", async () => {
    const { access, rows, ctxFor } = setup();
    const r = await access.createWorkspace(ctxFor("owner"), { name: "X", datastore: "ds-1" });
    expect(r).toEqual({ ok: false, error: expect.objectContaining({ code: "bad_request", detail: DATASTORE_GONE }) });
    expect(rows).toEqual([]);
  });
});
