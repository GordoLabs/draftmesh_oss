import { expect, it, vi } from "vitest";
import { createDocReadStore } from "../src/workspaces/doc-read-store";
import { docReadResponse } from "./helpers";

it("invalidates an already-authorized background GET when a newer authorization probe refuses access", async () => {
  let finishOld!: (response: Response) => void;
  const old = new Promise<Response>((resolve) => { finishOld = resolve; });
  const request = vi.fn(async () => docReadResponse({ content: "saved", versionId: "V1" }))
    .mockResolvedValueOnce(docReadResponse({ content: "saved", versionId: "V1" }))
    .mockImplementationOnce(() => old)
    .mockResolvedValueOnce(new Response("{}", { status: 404 }));
  const store = createDocReadStore({ request });
  await store.open("ws", "plan.md");
  let preserved = false;
  store.registerAccessLossHandler?.(() => { preserved = store.getState().status === "loaded"; });
  const background = store.trySilentRefresh("ws", "plan.md");
  expect(await store.recheckAuthorization?.("ws", "plan.md")).toBe("access_lost");
  expect(preserved).toBe(true);
  finishOld(docReadResponse({ content: "stale authorized content", versionId: "V2" }));
  await background;
  expect(store.getState().status).toBe("failed");
});

it("adopts current capability headers while preserving saved bytes and version for dirty reconciliation", async () => {
  const fresh = docReadResponse({ content: "changed remotely", versionId: "V2" });
  fresh.headers.set("x-dm-capability", "view");
  const request = vi.fn(async () => fresh).mockResolvedValueOnce(docReadResponse({ content: "saved", versionId: "V1" }));
  const store = createDocReadStore({ request });
  await store.open("ws", "plan.md");
  expect(await store.recheckAuthorization?.("ws", "plan.md")).toBe("allowed");
  expect(store.getState()).toMatchObject({ status: "loaded", content: "saved", versionId: "V1", capability: "view" });
});

it("#1185: the authorization recheck refreshes where the access came from", async () => {
  const fresh = docReadResponse({ content: "changed remotely", versionId: "V2" });
  fresh.headers.set("x-dm-capability", "comment");
  fresh.headers.set("x-dm-access-source", "workspace-group");
  fresh.headers.set("x-dm-access-group", "W-7%20team");
  const initial = docReadResponse({ content: "saved", versionId: "V1" });
  initial.headers.set("x-dm-capability", "edit");
  initial.headers.set("x-dm-access-source", "document");
  const request = vi.fn(async () => fresh).mockResolvedValueOnce(initial);
  const store = createDocReadStore({ request });
  await store.open("ws", "plan.md");
  expect(store.getState()).toMatchObject({ accessSource: { kind: "document", group: null } });
  expect(await store.recheckAuthorization?.("ws", "plan.md")).toBe("allowed");
  expect(store.getState()).toMatchObject({
    status: "loaded",
    content: "saved",
    versionId: "V1",
    capability: "comment",
    accessSource: { kind: "workspace", group: { name: "W-7 team" } },
  });
});

it("hands an observer the recheck's version and bytes without adopting them", async () => {
  const request = vi.fn(async () => docReadResponse({ content: "changed remotely", versionId: "V2" }))
    .mockResolvedValueOnce(docReadResponse({ content: "saved", versionId: "V1" }));
  const store = createDocReadStore({ request });
  await store.open("ws", "plan.md");
  const observe = vi.fn();
  expect(await store.recheckAuthorization?.("ws", "plan.md", observe)).toBe("allowed");
  expect(observe).toHaveBeenCalledWith({ versionId: "V2", content: "changed remotely" });
  expect(store.getState()).toMatchObject({ status: "loaded", content: "saved", versionId: "V1" });
});
