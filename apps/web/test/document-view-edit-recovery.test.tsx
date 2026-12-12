// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { DocumentView } from "../src/ui/document-view";
import { createConnectionStore } from "../src/connection/connection-store";
import { createDocReadStore } from "../src/workspaces/doc-read-store";
import { createDocSaveStore } from "../src/workspaces/doc-save-store";
import { createDocHistoryStore } from "../src/workspaces/doc-history-store";
import { createMarkerOpStore } from "../src/workspaces/marker-op-store";
import { createApprovalOpStore } from "../src/workspaces/approval-op-store";
import { createSignoffRequestOpStore } from "../src/workspaces/signoff-request-op-store";
import { editRecoveryKey, readEditRecovery, rememberEditRecovery } from "../src/workspaces/edit-recovery";
import { getCmView } from "./cm-test-utils";
import { ensureCodeView, findDocSurface, forgetCodeView, getDocString, getPmEditor, pmTypeText } from "./pm-test-utils";
import { http } from "msw";
import { docReadResponse, docSaveResponse, infoResponse, stubProvider, TOKEN } from "./helpers";
import { mswFetch } from "./msw-fetch";

const principal = { principalId: "p-recovery", displayName: "Recovery tester", email: null, principalKind: "user" as const };
const ws = "ws-recovery";
const path = "plan.md";
const saved = "# Saved\n\nThe saved document.\n";
const unsaved = "# Saved\n\nThe final unsaved edit.\n";
afterEach(() => { cleanup(); sessionStorage.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function mount(content: string, principalId = principal.principalId, afterOpen?: () => Response, capability?: string) {
  let reads = 0;
  const fetchFn = mswFetch(
    http.get("*/v1/info", () => infoResponse()),
    http.get(`*/v1/workspaces/${ws}/docs/${path}`, () =>
      reads++ > 0 && afterOpen ? afterOpen() : docReadResponse({ content, versionId: "V-server", capability })
    ),
    http.put(`*/v1/workspaces/${ws}/docs/${path}`, () =>
      new Response(JSON.stringify({ code: "server_error", message: "offline", retryable: true }), { status: 500 })
    ),
  );
  const connection = createConnectionStore({ discovery: stubProvider({ port: 4545, token: TOKEN }), fetchFn });
  await connection.connect();
  const connected = connection.getState();
  if (connected.status !== "connected") throw new Error("not connected");
  const request = connected.request;
  const read = createDocReadStore({ request });
  render(<DocumentView docReadStore={read} docSaveStore={createDocSaveStore({ request })}
    docHistoryStore={createDocHistoryStore({ request })} markerOpStore={createMarkerOpStore({ request })}
    approvalOpStore={createApprovalOpStore({ request })} signoffRequestOpStore={createSignoffRequestOpStore({ request })}
    request={request} currentPrincipal={{ ...principal, principalId }} />);
  await act(async () => { await read.open(ws, path); });
  await findDocSurface();
  return { fetchFn, read };
}

it("restores exact unsaved bytes against either confirmed or in-flight saved baseline", async () => {
  rememberEditRecovery(editRecoveryKey(principal.principalId, ws, path), {
    principalId: principal.principalId, content: unsaved, savedContents: [saved, "# Pending save\n"],
  });
  await mount("# Pending save\n");
  await waitFor(() => expect(getDocString()).toBe(unsaved));
  expect(screen.queryByRole("button", { name: "Download unsaved edit" })).toBeNull();
});

it("retains a divergent draft for review without replacing or saving the newer server document", async () => {
  rememberEditRecovery(editRecoveryKey(principal.principalId, ws, path), {
    principalId: principal.principalId, content: unsaved, savedContents: [saved],
  });
  const newer = "# Changed elsewhere\n";
  const { fetchFn } = await mount(newer);
  expect(getDocString()).toBe(newer);
  expect(screen.getByRole("button", { name: "Download unsaved edit" })).toBeTruthy();
  expect(fetchFn.mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(0);
});

it("checks revoked access over a dirty buffer, suppresses the document and preserves a local download", async () => {
  let revoked = false;
  const { read } = await mount(saved, principal.principalId, () => revoked
    ? new Response("{}", { status: 404 }) : docReadResponse({ content: saved, versionId: "V-server" }));
  fireEvent.click(screen.getByRole("button", { name: /^Edit$/ }));
  ensureCodeView(); // #1461 U5.2: the CM6 buffer is live only in Code
  act(() => { const view = getCmView(); view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: unsaved } }); });
  await waitFor(() => expect(read.getState().status).toBe("loaded"));
  revoked = true;
  let outcome: string | undefined;
  await act(async () => { outcome = await read.recheckAuthorization?.(ws, path); });
  expect(outcome).toBe("access_lost");
  expect(screen.queryByTestId("cm-host")).toBeNull();
  expect(screen.getByRole("button", { name: "Download unsaved edit" })).toBeTruthy();
  expect(readEditRecovery(editRecoveryKey(principal.principalId, ws, path), principal.principalId)?.content).toBe(unsaved);
});

it("does not offer another principal's recovery or apply it to the document", async () => {
  rememberEditRecovery(editRecoveryKey(principal.principalId, ws, path), {
    principalId: principal.principalId, content: unsaved, savedContents: [saved],
  });
  await mount(saved, "p-other");
  expect(getDocString()).toBe(saved);
  expect(screen.queryByRole("button", { name: "Download unsaved edit" })).toBeNull();
});

it("offers pending suggestions for review even when their original saved document is unchanged", async () => {
  rememberEditRecovery(editRecoveryKey(principal.principalId, ws, path), {
    principalId: principal.principalId, content: saved, savedContents: [saved],
    pendingSuggestions: [{ before: "saved", after: "proposed" }],
  });
  const { fetchFn } = await mount(saved);
  expect(screen.getByText(/Check whether they were saved before proposing them again/)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Download unsaved edit" })).toBeTruthy();
  expect(fetchFn.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(0);
});

it("offers Suggest-only recovery as a local download without restoring raw edits or replaying writes", async () => {
  const pendingSuggestions = [{ before: "saved", after: "proposed" }];
  rememberEditRecovery(editRecoveryKey(principal.principalId, ws, path), {
    principalId: principal.principalId, content: unsaved, savedContents: [saved], pendingSuggestions,
  });
  const { fetchFn } = await mount(saved, principal.principalId, undefined, "suggest");
  expect(getDocString()).toBe(saved);
  expect(screen.getByText(/Check whether they were saved before proposing them again/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: /^Edit$/ })).toBeNull();
  let downloaded: Blob | undefined;
  const createUrl = vi.fn((blob: Blob) => {
    downloaded = blob as Blob;
    return "blob:pending-recovery";
  });
  vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: createUrl, revokeObjectURL: vi.fn() }));
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  fireEvent.click(screen.getByRole("button", { name: "Download unsaved edit" }));
  expect(createUrl).toHaveBeenCalledTimes(1);
  const downloadedText = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = reject;
    reader.readAsText(downloaded!);
  });
  expect(JSON.parse(downloadedText)).toEqual({ document: unsaved, pendingSuggestions });
  // Wait beyond the edit debounce: hydration must not arm an automatic PUT.
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1000)); });
  expect(fetchFn.mock.calls.filter(([, init]) => ["PUT", "POST"].includes(init?.method ?? "GET"))).toHaveLength(0);
  expect(getDocString()).toBe(saved);
});

// #1608: the principal can arrive after the document seeded (a late
// /v1/identity), turning the recovery key from null into a key on an
// already-open document. These mount without one and hand it in later.
async function mountWithoutPrincipal(over: { readCapability: () => string | undefined }) {
  const puts: Array<{ content: string; baseVersionId: string }> = [];
  const fetchFn = mswFetch(
    http.get("*/v1/info", () => infoResponse()),
    http.get(`*/v1/workspaces/${ws}/docs/${path}`, () => {
      const capability = over.readCapability();
      return docReadResponse({ content: saved, versionId: "V-server", ...(capability === undefined ? {} : { capability }) });
    }),
    http.put(`*/v1/workspaces/${ws}/docs/${path}`, async ({ request: put }) => {
      puts.push(await put.json() as { content: string; baseVersionId: string });
      return docSaveResponse(`V-saved-${puts.length}`);
    }),
  );
  const connection = createConnectionStore({ discovery: stubProvider({ port: 4545, token: TOKEN }), fetchFn });
  await connection.connect();
  const connected = connection.getState();
  if (connected.status !== "connected") throw new Error("not connected");
  const request = connected.request;
  const read = createDocReadStore({ request });
  const saveStore = createDocSaveStore({ request });
  const view = (currentPrincipal: typeof principal | undefined) => (
    <DocumentView docReadStore={read} docSaveStore={saveStore}
      docHistoryStore={createDocHistoryStore({ request })} markerOpStore={createMarkerOpStore({ request })}
      approvalOpStore={createApprovalOpStore({ request })} signoffRequestOpStore={createSignoffRequestOpStore({ request })}
      request={request} {...(currentPrincipal === undefined ? {} : { currentPrincipal })} />
  );
  const { rerender } = render(view(undefined));
  await act(async () => { await read.open(ws, path); });
  await findDocSurface();
  return { read, saveStore, puts, identityArrives: () => rerender(view(principal)) };
}

it("never re-seeds a stale recovery over bytes saved after a late identity found the editor dirty (#1608)", async () => {
  rememberEditRecovery(editRecoveryKey(principal.principalId, ws, path), {
    principalId: principal.principalId, content: unsaved, savedContents: [saved],
  });
  const typed = "# Saved\n\nTyped before the identity arrived.\n";
  const { read, saveStore, puts, identityArrives } = await mountWithoutPrincipal({ readCapability: () => undefined });
  fireEvent.click(screen.getByRole("button", { name: /^Edit$/ }));
  ensureCodeView();
  act(() => { const view = getCmView(); view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: typed } }); });
  // The identity lands while the editor is dirty: the recovery check is skipped.
  identityArrives();
  await waitFor(() => expect(puts).toHaveLength(1), { timeout: 5000 });
  expect(puts[0]).toEqual({ content: typed, baseVersionId: "V-server" });
  await waitFor(() => expect(saveStore.getState().status).toBe("saved"));
  // A clean re-run of the seed effect: an authorization re-check rebuilds the
  // loaded state with the open-time bytes and version still in it.
  let outcome: string | undefined;
  await act(async () => { outcome = await read.recheckAuthorization?.(ws, path); });
  expect(outcome).toBe("allowed");
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
  expect(getDocString()).toBe(typed);
  // The next save builds on the version the first save produced.
  const next = "# Saved\n\nTyped, saved, then typed again.\n";
  ensureCodeView();
  act(() => { const view = getCmView(); view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: next } }); });
  // A manual save: a follow-up autosave waits out the hosted cadence floor.
  fireEvent.keyDown(document, { key: "s", metaKey: true });
  await waitFor(() => expect(puts).toHaveLength(2));
  expect(puts[1]).toEqual({ content: next, baseVersionId: "V-saved-1" });
  // The old draft no longer sits on the saved base, so it is offered, not applied.
  expect(screen.getByRole("button", { name: "Download unsaved edit" })).toBeTruthy();
});

it("re-checks the recovery when a capability that gated it rises after the identity arrived (#1608)", async () => {
  rememberEditRecovery(editRecoveryKey(principal.principalId, ws, path), {
    principalId: principal.principalId, content: unsaved, savedContents: [saved],
  });
  let capability: string | undefined = "comment";
  const { read, identityArrives } = await mountWithoutPrincipal({ readCapability: () => capability });
  // The identity lands while this reader cannot suggest: nothing to recover yet.
  identityArrives();
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
  expect(getDocString()).toBe(saved);
  capability = undefined;
  let outcome: string | undefined;
  await act(async () => { outcome = await read.recheckAuthorization?.(ws, path); });
  expect(outcome).toBe("allowed");
  await waitFor(() => expect(getDocString()).toBe(unsaved));
});

it("keeps an offered download when a capability drops after the identity arrived (#1608)", async () => {
  rememberEditRecovery(editRecoveryKey(principal.principalId, ws, path), {
    principalId: principal.principalId, content: unsaved, savedContents: ["# An older saved document\n"],
  });
  let capability: string | undefined;
  const { read, identityArrives } = await mountWithoutPrincipal({ readCapability: () => capability });
  identityArrives();
  await waitFor(() => expect(screen.getByRole("button", { name: "Download unsaved edit" })).toBeTruthy());
  capability = "comment";
  await act(async () => { await read.recheckAuthorization?.(ws, path); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
  expect(getDocString()).toBe(saved);
  expect(screen.getByRole("button", { name: "Download unsaved edit" })).toBeTruthy();
});

it("keeps the offered draft when a capability re-check rides another writer's version (#1608)", async () => {
  forgetCodeView(ws, [path]); // earlier cases entered Code; this one judges the PM view's mode
  rememberEditRecovery(editRecoveryKey(principal.principalId, ws, path), {
    principalId: principal.principalId, content: unsaved, savedContents: [saved],
  });
  const other = "# Saved\n\nAnother writer's newer document.\n";
  let server: { content: string; versionId: string; capability?: string } = { content: saved, versionId: "V-1", capability: "suggest" };
  const puts: Array<{ content: string; baseVersionId: string }> = [];
  const fetchFn = mswFetch(
    http.get("*/v1/info", () => infoResponse()),
    http.get(`*/v1/workspaces/${ws}/docs/${path}`, () =>
      docReadResponse({ content: server.content, versionId: server.versionId, ...(server.capability === undefined ? {} : { capability: server.capability }) })),
    http.put(`*/v1/workspaces/${ws}/docs/${path}`, async ({ request: put }) => {
      puts.push(await put.json() as { content: string; baseVersionId: string });
      return docSaveResponse(`V-saved-${puts.length}`);
    }),
  );
  const connection = createConnectionStore({ discovery: stubProvider({ port: 4545, token: TOKEN }), fetchFn });
  await connection.connect();
  const connected = connection.getState();
  if (connected.status !== "connected") throw new Error("not connected");
  const request = connected.request;
  const read = createDocReadStore({ request });
  render(<DocumentView docReadStore={read} docSaveStore={createDocSaveStore({ request })}
    docHistoryStore={createDocHistoryStore({ request })} markerOpStore={createMarkerOpStore({ request })}
    approvalOpStore={createApprovalOpStore({ request })} signoffRequestOpStore={createSignoffRequestOpStore({ request })}
    request={request} currentPrincipal={principal} />);
  await act(async () => { await read.open(ws, path); });
  await findDocSurface();
  // Suggest-only: the raw edit cannot be restored, so it is offered as a download.
  expect(getDocString()).toBe(saved);
  expect(screen.getByRole("button", { name: "Download unsaved edit" })).toBeTruthy();
  // Edit is granted and another writer saves; one refresh brings both. The
  // re-check must judge the draft against V-2, not the stale V-1 it was offered on.
  server = { content: other, versionId: "V-2" };
  await act(async () => { await read.silentRefresh(ws, path); });
  // Wait beyond the edit debounce: a re-seeded draft would arm an automatic PUT.
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1500)); });
  expect(screen.getByRole("button", { name: "Download unsaved edit" })).toBeTruthy();
  expect(getDocString()).toBe(other);
  // Not forced into Edit: the view stays read-only.
  expect(getPmEditor().isEditable).toBe(false);
  expect(puts).toHaveLength(0);
  expect(fetchFn.mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(0);
});

it("restores the draft when a capability rise rides a HEAD move on another document (#1608)", async () => {
  forgetCodeView(ws, [path]);
  rememberEditRecovery(editRecoveryKey(principal.principalId, ws, path), {
    principalId: principal.principalId, content: unsaved, savedContents: [saved],
  });
  let server: { versionId: string; capability: string } = { versionId: "V-1", capability: "suggest" };
  const puts: Array<{ content: string; baseVersionId: string }> = [];
  const fetchFn = mswFetch(
    http.get("*/v1/info", () => infoResponse()),
    http.get(`*/v1/workspaces/${ws}/docs/${path}`, () =>
      docReadResponse({ content: saved, versionId: server.versionId, capability: server.capability })),
    http.put(`*/v1/workspaces/${ws}/docs/${path}`, async ({ request: put }) => {
      puts.push(await put.json() as { content: string; baseVersionId: string });
      return docSaveResponse(`V-saved-${puts.length}`);
    }),
  );
  const connection = createConnectionStore({ discovery: stubProvider({ port: 4545, token: TOKEN }), fetchFn });
  await connection.connect();
  const connected = connection.getState();
  if (connected.status !== "connected") throw new Error("not connected");
  const request = connected.request;
  const read = createDocReadStore({ request });
  render(<DocumentView docReadStore={read} docSaveStore={createDocSaveStore({ request })}
    docHistoryStore={createDocHistoryStore({ request })} markerOpStore={createMarkerOpStore({ request })}
    approvalOpStore={createApprovalOpStore({ request })} signoffRequestOpStore={createSignoffRequestOpStore({ request })}
    request={request} currentPrincipal={principal} />);
  await act(async () => { await read.open(ws, path); });
  await findDocSurface();
  // Suggest-only: the raw edit cannot be restored, so it is offered as a download.
  expect(getDocString()).toBe(saved);
  expect(screen.getByRole("button", { name: "Download unsaved edit" })).toBeTruthy();
  // Edit is granted on a refresh whose version moved only because ANOTHER
  // document was committed (versionId is the workspace HEAD): this document's
  // bytes are the ones the draft sits on, so the draft is restored.
  server = { versionId: "V-head-moved", capability: "edit" };
  await act(async () => { await read.silentRefresh(ws, path); });
  await waitFor(() => expect(getDocString()).toBe(unsaved));
  expect(screen.queryByRole("button", { name: "Download unsaved edit" })).toBeNull();
});

// #1611/#1612: a principal present at open, a mutable server read and a PUT
// that succeeds — optionally held until the test releases it.
async function mountLive(initial: { content: string; versionId: string; capability?: string }) {
  forgetCodeView(ws, [path]);
  const server = { ...initial };
  const puts: Array<{ content: string; baseVersionId: string }> = [];
  let gate: Promise<void> | null = null;
  const fetchFn = mswFetch(
    http.get("*/v1/info", () => infoResponse()),
    http.get(`*/v1/workspaces/${ws}/docs/${path}`, () =>
      docReadResponse({ content: server.content, versionId: server.versionId, ...(server.capability === undefined ? {} : { capability: server.capability }) })),
    http.put(`*/v1/workspaces/${ws}/docs/${path}`, async ({ request: put }) => {
      puts.push(await put.json() as { content: string; baseVersionId: string });
      const n = puts.length;
      if (gate !== null) await gate;
      return docSaveResponse(`V-saved-${n}`);
    }),
  );
  const connection = createConnectionStore({ discovery: stubProvider({ port: 4545, token: TOKEN }), fetchFn });
  await connection.connect();
  const connected = connection.getState();
  if (connected.status !== "connected") throw new Error("not connected");
  const request = connected.request;
  const read = createDocReadStore({ request });
  const saveStore = createDocSaveStore({ request });
  render(<DocumentView docReadStore={read} docSaveStore={saveStore}
    docHistoryStore={createDocHistoryStore({ request })} markerOpStore={createMarkerOpStore({ request })}
    approvalOpStore={createApprovalOpStore({ request })} signoffRequestOpStore={createSignoffRequestOpStore({ request })}
    request={request} currentPrincipal={principal} />);
  await act(async () => { await read.open(ws, path); });
  await findDocSurface();
  const holdPuts = () => {
    let release!: () => void;
    gate = new Promise<void>((resolve) => { release = resolve; });
    return () => { gate = null; release(); };
  };
  return { server, puts, read, saveStore, fetchFn, holdPuts };
}

it("retires a restored draft once a save typed past it succeeds, so no stale download is offered later (#1611)", async () => {
  const key = editRecoveryKey(principal.principalId, ws, path);
  rememberEditRecovery(key, { principalId: principal.principalId, content: unsaved, savedContents: [saved] });
  const { server, puts, read, saveStore } = await mountLive({ content: saved, versionId: "V-1" });
  await waitFor(() => expect(getDocString()).toBe(unsaved));
  // Typed past the draft before its first autosave: the save stores other bytes.
  pmTypeText(" More", { at: "end" });
  fireEvent.keyDown(document, { key: "s", metaKey: true });
  await waitFor(() => expect(saveStore.getState().status).toBe("saved"));
  expect(puts).toHaveLength(1);
  expect(puts[0]!.content).not.toBe(unsaved);
  expect(puts[0]!.content).toContain("More");
  expect(readEditRecovery(key, principal.principalId)).toBeNull();
  // A clean re-check later — edit is withdrawn, then granted again — finds nothing to offer.
  server.content = puts[0]!.content;
  server.versionId = "V-saved-1";
  server.capability = "suggest";
  await act(async () => { await read.silentRefresh(ws, path); });
  server.capability = "edit";
  await act(async () => { await read.silentRefresh(ws, path); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
  expect(screen.queryByRole("button", { name: "Download unsaved edit" })).toBeNull();
});

it("keeps a newer draft written while an older save of the restored buffer was in flight (#1611)", async () => {
  const key = editRecoveryKey(principal.principalId, ws, path);
  rememberEditRecovery(key, { principalId: principal.principalId, content: unsaved, savedContents: [saved] });
  const { puts, saveStore, holdPuts } = await mountLive({ content: saved, versionId: "V-1" });
  await waitFor(() => expect(getDocString()).toBe(unsaved));
  const release = holdPuts();
  pmTypeText(" More", { at: "end" });
  fireEvent.keyDown(document, { key: "s", metaKey: true });
  await waitFor(() => expect(puts).toHaveLength(1));
  // Newer unsaved bytes are retained (a departure) while that save is in flight.
  const newer = "# Saved\n\nA newer unsaved edit.\n";
  rememberEditRecovery(key, { principalId: principal.principalId, content: newer, savedContents: [saved, puts[0]!.content] });
  await act(async () => { release(); });
  await waitFor(() => expect(saveStore.getState().status).toBe("saved"));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
  expect(readEditRecovery(key, principal.principalId)?.content).toBe(newer);
});

it("does not remount or switch to Edit when edit is granted over a recovery of pending suggestions only (#1612)", async () => {
  const key = editRecoveryKey(principal.principalId, ws, path);
  rememberEditRecovery(key, {
    principalId: principal.principalId, content: saved, savedContents: [saved],
    pendingSuggestions: [{ before: "saved", after: "proposed" }],
  });
  const { server, read, fetchFn } = await mountLive({ content: saved, versionId: "V-1", capability: "suggest" });
  expect(screen.getByRole("button", { name: "Download unsaved edit" })).toBeTruthy();
  const before = getPmEditor();
  const beforeDom = before.view.dom;
  expect(before.isEditable).toBe(false);
  server.capability = "edit";
  await act(async () => { await read.silentRefresh(ws, path); });
  // The capability really rose: Edit is offered now.
  await waitFor(() => expect(screen.getByRole("button", { name: /^Edit$/ })).toBeTruthy());
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
  expect(getPmEditor()).toBe(before);
  expect(getPmEditor().view.dom).toBe(beforeDom);
  expect(getPmEditor().isEditable).toBe(false);
  expect(getDocString()).toBe(saved);
  // The suggestions are still offered for review, and nothing is replayed.
  expect(screen.getByRole("button", { name: "Download unsaved edit" })).toBeTruthy();
  expect(screen.getByText(/Check whether they were saved before proposing them again/)).toBeTruthy();
  expect(fetchFn.mock.calls.filter(([, init]) => ["PUT", "POST"].includes(init?.method ?? "GET"))).toHaveLength(0);
});
