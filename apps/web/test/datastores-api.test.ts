import { describe, expect, it, vi } from "vitest";
import type { DaemonRequest } from "../src/connection/connection-store";
import {
  createDatastore,
  listDatastores,
  parseDatastore,
  parseDatastoreList,
  removeDatastore,
} from "../src/settings/datastores-api";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const builtin = { id: "default", name: "Default", kind: "file", durable: true, label: "file:data", builtin: true, createdAt: null };
const added = (id: string, createdAt: number) => ({
  id,
  name: `Store ${id}`,
  kind: "s3",
  durable: true,
  label: "s3://bucket",
  builtin: false,
  createdAt,
});

describe("parseDatastore", () => {
  it("accepts exactly the contract shape and drops extra keys", () => {
    expect(parseDatastore({ ...builtin, store: "file:/secret" })).toEqual(builtin);
  });

  it.each([
    ["no id", { ...builtin, id: "" }],
    ["unknown kind", { ...builtin, kind: "ftp" }],
    ["durable not boolean", { ...builtin, durable: "yes" }],
    ["builtin missing", { ...builtin, builtin: undefined }],
    ["createdAt a string", { ...builtin, createdAt: "1" }],
    ["label missing", { ...builtin, label: undefined }],
    ["not an object", [builtin]],
  ])("rejects %s", (_name, v) => {
    expect(parseDatastore(v)).toBeNull();
  });
});

describe("parseDatastoreList", () => {
  it("drops malformed entries, sorts builtin first then by createdAt, and fails closed on manageable", () => {
    const out = parseDatastoreList({ datastores: [added("b", 20), { id: 5 }, added("a", 10), builtin], manageable: "true" });
    expect(out?.datastores.map((d) => d.id)).toEqual(["default", "a", "b"]);
    expect(out?.manageable).toBe(false);
    expect(parseDatastoreList({ datastores: [], manageable: true })?.manageable).toBe(true);
  });

  it("is null without a datastores array", () => {
    expect(parseDatastoreList({})).toBeNull();
    expect(parseDatastoreList(null)).toBeNull();
  });
});

describe("datastores calls", () => {
  it("lists from GET /v1/instance/datastores", async () => {
    const request = vi.fn<DaemonRequest>(async () => json(200, { datastores: [builtin], manageable: true }));
    const r = await listDatastores(request);
    expect(request).toHaveBeenCalledWith("/v1/instance/datastores", undefined);
    expect(r).toEqual({ ok: true, value: { datastores: [builtin], manageable: true } });
  });

  it("creates with POST { name, store } and returns the parsed entry", async () => {
    const request = vi.fn<DaemonRequest>(async () => json(201, { datastore: added("x", 5) }));
    const r = await createDatastore(request, { name: "Team", store: "s3://bucket" });
    const [path, init] = request.mock.calls[0]!;
    expect(path).toBe("/v1/instance/datastores");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({ name: "Team", store: "s3://bucket" });
    expect(r.ok && r.value.id).toBe("x");
  });

  it("surfaces the server's detail on a refusal", async () => {
    const request = vi.fn<DaemonRequest>(async () =>
      json(400, { code: "bad_request", action: "fix_request", message: "Bad request.", retryable: false, detail: "Store URL is not valid." }),
    );
    const r = await createDatastore(request, { name: "Team", store: "nope" });
    expect(r).toEqual({ ok: false, status: 400, code: "bad_request", text: "Store URL is not valid." });
  });

  it("removes with DELETE on the encoded id", async () => {
    const request = vi.fn<DaemonRequest>(async () => json(200, { ok: true }));
    const r = await removeDatastore(request, "a/b");
    expect(request).toHaveBeenCalledWith("/v1/instance/datastores/a%2Fb", { method: "DELETE" });
    expect(r).toEqual({ ok: true, value: true });
  });

  it("a malformed 201 is an error", async () => {
    const request = vi.fn<DaemonRequest>(async () => json(201, { datastore: { id: "x" } }));
    const r = await createDatastore(request, { name: "Team", store: "temp:" });
    expect(r.ok).toBe(false);
  });
});
