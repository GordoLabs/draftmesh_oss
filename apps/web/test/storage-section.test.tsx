// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceSummary } from "@draftmesh/contracts";
import type { DaemonRequest } from "../src/connection/connection-store";
import type { InstanceCaller } from "../src/settings/instance-caller";

vi.mock("../src/workspaces/workspace-export", async (orig) => ({
  ...(await orig<typeof import("../src/workspaces/workspace-export")>()),
  downloadWorkspaceExport: vi.fn(),
}));

import { downloadWorkspaceExport } from "../src/workspaces/workspace-export";
import { StorageSection } from "../src/settings/storage-section";

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

const DEFAULT_DS = { id: "default", name: "Default", kind: "file", durable: true, label: "file:data", builtin: true, createdAt: null };

// Answers the datastores list (the built-in only); anything else is an empty body.
const request: DaemonRequest = vi.fn(async (path: string) =>
  path === "/v1/instance/datastores" ? json(200, { datastores: [DEFAULT_DS], manageable: true }) : new Response("{}"),
);

const OWNER: InstanceCaller = { status: "ready", memberId: "m1", role: "owner", displayName: "Ada", authMode: "session" };
const EDITOR: InstanceCaller = { status: "ready", memberId: "m2", role: "editor", displayName: "Cy", authMode: "session" };

function row(ws: string, path: string, extra: Record<string, unknown> = {}): WorkspaceSummary {
  return {
    ws,
    path,
    state: "synced",
    syncEnabled: true,
    availability: "available",
    preexistingGitDetected: false,
    writesNotice: `Saved by this DraftMesh server (${path}).`,
    ...extra,
  } as unknown as WorkspaceSummary;
}

const temp = (access: "owner" | "shared") =>
  row("W1", "scratch", { access, storage: { kind: "temp", durable: false, label: "temp:" } });

afterEach(() => {
  cleanup();
  vi.mocked(downloadWorkspaceExport).mockReset();
});

function rowOf(ws: string): HTMLElement {
  return document.querySelector(`[data-dm-storage-row="${ws}"]`) as HTMLElement;
}

describe("StorageSection", () => {
  it("shows a temp row as not saved, with the notice and an Export button for an owner", async () => {
    vi.mocked(downloadWorkspaceExport).mockResolvedValue({ ok: false, message: "Export refused by policy." });
    render(<StorageSection request={request} caller={EDITOR} workspaces={[temp("owner")]} />);
    const r = within(rowOf("W1"));
    expect(r.getByText("Temporary (memory)")).toBeTruthy();
    expect(r.getByText("No, lost on restart")).toBeTruthy();
    expect(screen.getByText(/Not saved: this workspace is held in memory/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Export workspace (.zip)" }));
    expect(downloadWorkspaceExport).toHaveBeenCalledWith(request, "W1", "scratch");
    await waitFor(() => expect(screen.getByText("Export refused by policy.")).toBeTruthy());
  });

  it("offers no Export button on a shared temp row", () => {
    render(<StorageSection request={request} caller={EDITOR} workspaces={[temp("shared")]} />);
    expect(screen.getByText(/Not saved:/)).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText("An owner or editor can export it.")).toBeTruthy();
  });

  it("shows a file row as Folder with the label verbatim and no notice", () => {
    const label = "file://data/<ws>?x=1";
    render(
      <StorageSection
        request={request}
        caller={EDITOR}
        workspaces={[row("W2", "notes", { access: "owner", storage: { kind: "file", durable: true, label } })]}
      />,
    );
    const r = within(rowOf("W2"));
    expect(r.getByText("Folder")).toBeTruthy();
    expect(r.getByText(label)).toBeTruthy();
    expect(r.getByText("Yes")).toBeTruthy();
    expect(screen.queryByText(/Not saved:/)).toBeNull();
  });

  it("shows a row without a fact as — with the writesNotice", () => {
    render(<StorageSection request={request} caller={EDITOR} workspaces={[row("W3", "legacy")]} />);
    const r = within(rowOf("W3"));
    expect(r.getAllByText("—")).toHaveLength(2);
    expect(r.getByText("Saved by this DraftMesh server (legacy).")).toBeTruthy();
  });

  it("sorts rows by display name and has no edit controls", () => {
    render(
      <StorageSection
        request={request}
        caller={EDITOR}
        workspaces={[
          row("W5", "zeta", { storage: { kind: "s3", durable: true, label: "s3://bucket" } }),
          row("W4", "alpha", { storage: { kind: "github", durable: true, label: "github:o/r" } }),
        ]}
      />,
    );
    const order = [...document.querySelectorAll("[data-dm-storage-row]")].map((e) => e.getAttribute("data-dm-storage-row"));
    expect(order).toEqual(["W4", "W5"]);
    expect(screen.getByText("S3-compatible bucket")).toBeTruthy();
    expect(screen.getByText("GitHub repository")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
  });
});

type Call = { path: string; method: string; body: unknown };

const ADDED = { id: "ds1", name: "Team bucket", kind: "s3", durable: true, label: "s3://team-docs", builtin: false, createdAt: 10 };
// A clearly fake connection string: no real host, no real password.
const FAKE_CONN = "postgres://app:fake-not-a-secret@db.example.com/dm";

function server(opts: { manageable?: boolean; post?: (body: unknown) => Response; del?: () => Response } = {}) {
  let datastores: unknown[] = [DEFAULT_DS, ADDED];
  const calls: Call[] = [];
  const req = vi.fn<DaemonRequest>(async (path, init) => {
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    calls.push({ path, method, body });
    if (path === "/v1/instance/datastores" && method === "GET") {
      return json(200, { datastores, manageable: opts.manageable ?? true });
    }
    if (path === "/v1/instance/datastores" && method === "POST") {
      if (opts.post) return opts.post(body);
      const b = body as { name: string };
      const created = { id: "ds2", name: b.name, kind: "file", durable: true, label: "file:new", builtin: false, createdAt: 20 };
      datastores = [...datastores, created];
      return json(201, { datastore: created });
    }
    if (path === "/v1/instance/datastores/ds1" && method === "DELETE") {
      if (opts.del) return opts.del();
      datastores = datastores.filter((d) => (d as { id: string }).id !== "ds1");
      return json(200, { ok: true });
    }
    return json(404, { code: "not_found", message: "Not found" });
  });
  return { req, calls };
}

function dsRow(id: string): HTMLElement {
  return document.querySelector(`[data-dm-datastore-row="${id}"]`) as HTMLElement;
}

describe("StorageSection → Datastores", () => {
  it("lists the datastores with kind, label and durability for anyone", async () => {
    const { req } = server();
    render(<StorageSection request={req} caller={EDITOR} workspaces={[]} />);
    await waitFor(() => expect(dsRow("ds1")).toBeTruthy());
    const r = within(dsRow("ds1"));
    expect(r.getByText("Team bucket")).toBeTruthy();
    expect(r.getByText("S3-compatible bucket")).toBeTruthy();
    expect(r.getByText("s3://team-docs")).toBeTruthy();
    expect(r.getByText("Yes")).toBeTruthy();
    expect(within(dsRow("default")).getByText("Default")).toBeTruthy();
  });

  it("a non-owner gets no form and no Remove", async () => {
    const { req } = server();
    render(<StorageSection request={req} caller={EDITOR} workspaces={[]} />);
    await waitFor(() => expect(dsRow("ds1")).toBeTruthy());
    expect(screen.queryByRole("form", { name: "Add datastore" })).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("an unresolved caller gets no owner controls (fail closed)", async () => {
    const { req } = server();
    render(<StorageSection request={req} caller={{ status: "unknown", authMode: "session" }} workspaces={[]} />);
    await waitFor(() => expect(dsRow("ds1")).toBeTruthy());
    expect(screen.queryByRole("form", { name: "Add datastore" })).toBeNull();
  });

  it("an owner sees the form, and Remove on added rows only", async () => {
    const { req } = server();
    render(<StorageSection request={req} caller={OWNER} workspaces={[]} />);
    await waitFor(() => expect(screen.getByRole("form", { name: "Add datastore" })).toBeTruthy());
    expect(within(dsRow("ds1")).getByRole("button", { name: "Remove Team bucket" })).toBeTruthy();
    expect(within(dsRow("default")).queryByRole("button")).toBeNull();
  });

  it("manageable false: one line, no form, no Remove, even for an owner", async () => {
    const { req } = server({ manageable: false });
    render(<StorageSection request={req} caller={OWNER} workspaces={[]} />);
    await waitFor(() => expect(screen.getByText(/server operator has turned off managing datastores/)).toBeTruthy());
    expect(screen.queryByRole("form", { name: "Add datastore" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Remove/ })).toBeNull();
    expect(dsRow("ds1")).toBeTruthy();
  });

  it("a successful add posts { name, store } and refreshes the list", async () => {
    const { req, calls } = server();
    render(<StorageSection request={req} caller={OWNER} workspaces={[]} />);
    await waitFor(() => expect(screen.getByRole("form", { name: "Add datastore" })).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: " Archive " } });
    fireEvent.change(screen.getByLabelText("Folder path"), { target: { value: "/srv/archive" } });
    fireEvent.click(screen.getByRole("button", { name: "Add datastore" }));
    await waitFor(() => expect(dsRow("ds2")).toBeTruthy());
    const post = calls.find((c) => c.method === "POST");
    expect(post?.body).toEqual({ name: "Archive", store: "file:/srv/archive" });
    expect(calls.filter((c) => c.method === "GET" && c.path === "/v1/instance/datastores")).toHaveLength(2);
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("");
  });

  it("shows the server's error detail and keeps the form", async () => {
    const detail = 'Store URL "s3://x" is not valid: the bucket name must be 3-63 characters.';
    const { req } = server({
      post: () => json(400, { code: "bad_request", action: "fix_request", message: "Bad request.", retryable: false, detail }),
    });
    render(<StorageSection request={req} caller={OWNER} workspaces={[]} />);
    await waitFor(() => expect(screen.getByRole("form", { name: "Add datastore" })).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Bad" } });
    fireEvent.change(screen.getByLabelText("Kind"), { target: { value: "s3" } });
    fireEvent.change(screen.getByLabelText("Bucket"), { target: { value: "x" } });
    fireEvent.click(screen.getByRole("button", { name: "Add datastore" }));
    await waitFor(() => expect(screen.getByText(detail)).toBeTruthy());
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Bad");
  });

  it("a required field left empty is refused without a request", async () => {
    const { req, calls } = server();
    render(<StorageSection request={req} caller={OWNER} workspaces={[]} />);
    await waitFor(() => expect(screen.getByRole("form", { name: "Add datastore" })).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Empty" } });
    fireEvent.click(screen.getByRole("button", { name: "Add datastore" }));
    expect(await screen.findByText("Folder path is required.")).toBeTruthy();
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("the Postgres connection string is a password field, sent once, then cleared and never in the DOM", async () => {
    const refusal = { code: "feature_unavailable", action: "fix_request", message: "Unavailable.", retryable: false, detail: "Install pg." };
    const { req, calls } = server({ post: () => json(409, refusal) });
    render(<StorageSection request={req} caller={OWNER} workspaces={[]} />);
    await waitFor(() => expect(screen.getByRole("form", { name: "Add datastore" })).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Pg" } });
    fireEvent.change(screen.getByLabelText("Kind"), { target: { value: "postgres" } });
    const conn = screen.getByLabelText("Connection string") as HTMLInputElement;
    expect(conn.type).toBe("password");
    expect(conn.getAttribute("autocomplete")).toBe("off");
    fireEvent.change(conn, { target: { value: FAKE_CONN } });
    fireEvent.click(screen.getByRole("button", { name: "Add datastore" }));
    await waitFor(() => expect(screen.getByText("Install pg.")).toBeTruthy());
    expect(calls.find((c) => c.method === "POST")?.body).toEqual({ name: "Pg", store: FAKE_CONN });
    expect((screen.getByLabelText("Connection string") as HTMLInputElement).value).toBe("");
    expect(document.body.innerHTML).not.toContain("fake-not-a-secret");
  });

  it("Postgres from the server's environment sends bare postgres:", async () => {
    const { req, calls } = server();
    render(<StorageSection request={req} caller={OWNER} workspaces={[]} />);
    await waitFor(() => expect(screen.getByRole("form", { name: "Add datastore" })).toBeTruthy());
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Pg env" } });
    fireEvent.change(screen.getByLabelText("Kind"), { target: { value: "postgres" } });
    fireEvent.click(screen.getByLabelText(/Use the server's DRAFTMESH_POSTGRES_URL/));
    expect(screen.queryByLabelText("Connection string")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add datastore" }));
    await waitFor(() => expect(calls.find((c) => c.method === "POST")?.body).toEqual({ name: "Pg env", store: "postgres:" }));
  });

  it("remove asks to confirm, then deletes and refreshes", async () => {
    const { req, calls } = server();
    render(<StorageSection request={req} caller={OWNER} workspaces={[]} />);
    await waitFor(() => expect(dsRow("ds1")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Remove Team bucket" }));
    const confirm = screen.getByRole("group", { name: "Confirm removing Team bucket" });
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);
    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("group", { name: "Confirm removing Team bucket" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Remove Team bucket" }));
    fireEvent.click(within(screen.getByRole("group", { name: "Confirm removing Team bucket" })).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(dsRow("ds1")).toBeNull());
    expect(calls.filter((c) => c.method === "DELETE").map((c) => c.path)).toEqual(["/v1/instance/datastores/ds1"]);
  });

  it("a refused remove shows the server's words on the row", async () => {
    const { req } = server({
      del: () => json(409, { code: "feature_unavailable", action: "fix_request", message: "Unavailable.", retryable: false, detail: "Turned off." }),
    });
    render(<StorageSection request={req} caller={OWNER} workspaces={[]} />);
    await waitFor(() => expect(dsRow("ds1")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Remove Team bucket" }));
    fireEvent.click(within(screen.getByRole("group", { name: "Confirm removing Team bucket" })).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(within(dsRow("ds1")).getByText("Turned off.")).toBeTruthy());
  });
});
